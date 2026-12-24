package store

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

// Options sets the lifetimes of the correlation state. Zero values select the defaults.
type Options struct {
	// SessionTTL keeps a session's cookie token (default 7 days) after its last use. The keys of
	// a session's evidence (its record, segments, bound connections, nonces and observations)
	// live at least RetainTTL plus a margin after they were written: no retention can end later
	// (the ingest service refuses longer ones), so no key expires while its session is kept,
	// whatever a concurrent opt-in does. The retention sweep deletes a session when its
	// retention ends; these lifetimes are only the backstop.
	SessionTTL time.Duration
	// ClaimLease is how long a payload claim stays pending without being committed or released
	// (default 2 minutes). A claim whose holder crashed or lost its connection then expires, and a
	// retry of the payload can claim it again.
	ClaimLease time.Duration
	// ConnTTL keeps connections that were never bound to a session (default 10 minutes, plan §6.1).
	ConnTTL time.Duration
	// NonceTTL keeps issued page nonces (default 24 hours). It is never shorter than the probe
	// window and its grace: a nonce that took probe observations is closed by the server at that
	// point (ProbeWindow), not by its expiry.
	NonceTTL time.Duration
	// StateTTL keeps statistics documents (default 45 days).
	StateTTL time.Duration
	// RetainTTL keeps the pointer from a session to its latest bundle manifest (default 30 days,
	// the raw-data retention of plan §11).
	RetainTTL time.Duration
	// VisitTTL is how long after its start a session takes new probe observations: a nonce issued
	// later takes none, and the session's own records end once the last nonce of the visit can no
	// longer probe (ProbeWindow and LateObservationGrace after the visit). Zero means no limit.
	// The server sets it to the retention of a session without an opt-in, so a session kept for 30
	// days after one gathers no new evidence past its visit.
	VisitTTL time.Duration
	// Now overrides the clock in tests.
	Now func() time.Time
}

func (o Options) withDefaults() Options {
	if o.SessionTTL <= 0 {
		o.SessionTTL = 7 * 24 * time.Hour
	}
	if o.ConnTTL <= 0 {
		o.ConnTTL = 10 * time.Minute
	}
	if o.ClaimLease <= 0 {
		o.ClaimLease = 2 * time.Minute
	}
	if o.NonceTTL <= 0 {
		o.NonceTTL = 24 * time.Hour
	}
	o.NonceTTL = max(o.NonceTTL, ProbeWindow+time.Minute)
	if o.StateTTL <= 0 {
		o.StateTTL = 45 * 24 * time.Hour
	}
	if o.RetainTTL <= 0 {
		o.RetainTTL = 30 * 24 * time.Hour
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return o
}

// Store is the capture server's correlation state over a Backend and a Blobs store.
type Store struct {
	seals sealTimes // of the pending list

	b     Backend
	blobs Blobs
	opt   Options
	// admitObs decides about probe observations (LimitObservations).
	admitObs func(ctx context.Context, sid string, size int64) bool
}

var _ Recorder = (*Store)(nil)

// New returns a Store.
func New(b Backend, blobs Blobs, opt Options) *Store {
	return &Store{b: b, blobs: blobs, opt: opt.withDefaults()}
}

// LimitObservations has admit asked about every probe observation that the store would take for a
// session, with its size as the bundle writes it, before the observation is charged to the
// session's budget. One that it refuses is refused as past that budget: it is counted among the
// session's dropped observations, and the probe gets ErrSessionFull. One for a closed nonce never
// comes to admit. It is for limits on what several sessions add together, such as those of one
// network; call it before anything is observed.
func (s *Store) LimitObservations(admit func(ctx context.Context, sid string, size int64) bool) {
	s.admitObs = admit
}

// Blobs returns the content-addressed store.
func (s *Store) Blobs() Blobs { return s.blobs }

// Options returns the effective lifetimes.
func (s *Store) Options() Options { return s.opt }

func (s *Store) now() time.Time { return s.opt.Now().UTC() }

// retentionMargin keeps session evidence a little past the end of its retention, so the sweeper
// deletes it before it expires.
const retentionMargin = time.Hour

// sessionTTL is the lifetime of a session's keys from now: evidenceTTL, or longer when the
// session's retention ends later still.
func (s *Store) sessionTTL(ctx context.Context, sid string) (time.Duration, error) {
	until, ok, err := s.RetainUntil(ctx, sid)
	if err != nil {
		return 0, err
	}
	return s.ttlUntil(until, ok), nil
}

func (s *Store) ttlUntil(until time.Time, ok bool) time.Duration {
	ttl := s.evidenceTTL()
	if ok {
		ttl = max(ttl, until.Sub(s.now())+retentionMargin)
	}
	return ttl
}

// evidenceTTL is the least lifetime of a session's evidence keys: longer than any retention a
// session can get (RetainTTL), so a key never depends on a retention read before an opt-in
// extended it. Writes that computed their lifetime before a concurrent ScheduleRetention, and an
// extension (keepSession) that failed partway, therefore never cut evidence short.
func (s *Store) evidenceTTL() time.Duration {
	return max(s.opt.SessionTTL, s.opt.RetainTTL+retentionMargin)
}

var safePartRE = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)

// SafeName makes a client-supplied value safe to use as a key part or a file name: values outside
// [A-Za-z0-9_.-]{1,128} are replaced by "~" and their SHA-256.
func SafeName(v string) string { return part(v) }

// part makes a client-supplied value safe to embed in a key.
func part(v string) string {
	if safePartRE.MatchString(v) {
		return v
	}
	return "~" + Digest([]byte(v))
}

// sessKey names a key of a session. The session id is a Redis Cluster hash tag, so that the
// atomic steps over several keys of one session (CommitSegment) stay in one slot.
func sessKey(sid, suffix string) string { return "sess:{" + part(sid) + "}" + suffix }

// connKey names a key of a connection. The connection is a hash tag, as the session id is in
// sessKey: a session joins and leaves it in one atomic step over its keys (BindConn, leaveConn).
func connKey(id, suffix string) string { return "conn:{" + part(id) + "}" + suffix }

// nonceKey names a key of a nonce. The nonce is a hash tag, as the session id is in sessKey: its
// series number observations in one atomic step over two of its keys (appendNumbered).
func nonceKey(n, suffix string) string { return "nonce:{" + part(n) + "}" + suffix }

func getJSON[T any](ctx context.Context, b Backend, key string) (T, bool, error) {
	var v T
	data, ok, err := b.Get(ctx, key)
	if err != nil || !ok {
		return v, ok, err
	}
	if err := json.Unmarshal(data, &v); err != nil {
		return v, false, fmt.Errorf("store: decode %s: %w", key, err)
	}
	return v, true, nil
}

func listJSON[T any](ctx context.Context, b Backend, key string) ([]T, error) {
	items, err := b.List(ctx, key)
	if err != nil {
		return nil, err
	}
	out := make([]T, 0, len(items))
	for _, item := range items {
		var v T
		if err := json.Unmarshal(item, &v); err != nil {
			return nil, fmt.Errorf("store: decode %s: %w", key, err)
		}
		out = append(out, v)
	}
	return out, nil
}

// encode returns v in JSON as the store keeps it. Without the escapes that json.Marshal makes for
// HTML it is as long as what the bundle writes of it: a client could else have a record take up six
// times what it counts.
func encode(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n")), nil
}

func mustJSON(v any) []byte {
	data, err := encode(v)
	if err != nil {
		panic(fmt.Sprintf("store: encode %T: %v", v, err))
	}
	return data
}

// SegmentSize returns the bytes that the record of a payload takes.
func SegmentSize(seg Segment) int64 { return int64(len(mustJSON(seg))) }

// StartSession creates the session record when sid is new and refreshes its lifetime otherwise.
// It reports whether the session was created.
func (s *Store) StartSession(ctx context.Context, sid string) (Session, bool, error) {
	return s.StartSessionAt(ctx, sid, s.now())
}

// StartSessionAt is StartSession with the creation time of a new session given (ingest replay
// mode takes it from the replayed segment).
func (s *Store) StartSessionAt(ctx context.Context, sid string, createdAt time.Time) (Session, bool, error) {
	if gone, err := s.Deleting(ctx, sid); err != nil {
		return Session{}, false, err
	} else if gone {
		return Session{}, false, ErrSessionClosed
	}
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return Session{}, false, err
	}
	sess := Session{SID: sid, CreatedAt: createdAt.UTC()}
	key := sessKey(sid, "")
	created, err := s.b.SetNX(ctx, key, mustJSON(sess), ttl)
	if err != nil {
		return sess, created, err
	}
	if created {
		// From its start a session is live: what it stores is kept by blob collection even
		// before its first bundle is sealed (a seal can fail, or the process can stop, between
		// a commit and its seal). DeleteSession takes it out again.
		return sess, true, s.b.AddMembers(ctx, liveBundlesKey, 0, sid)
	}
	existing, ok, err := getJSON[Session](ctx, s.b, key)
	if err != nil {
		return Session{}, false, err
	}
	if !ok { // expired between the two calls
		return s.StartSessionAt(ctx, sid, createdAt)
	}
	return existing, false, s.b.Expire(ctx, key, ttl)
}

// Session returns a session record. A session whose deletion has begun has none any more: nothing
// more is stored for it (Deleting).
func (s *Store) Session(ctx context.Context, sid string) (Session, bool, error) {
	// The mark is read first: the deletion takes it away together with the record.
	if gone, err := s.Deleting(ctx, sid); err != nil || gone {
		return Session{}, false, err
	}
	return getJSON[Session](ctx, s.b, sessKey(sid, ""))
}

type nonceRecord struct {
	SID      string    `json:"sid"`
	IssuedAt time.Time `json:"issuedAt"`
}

// IssueNonce issues a page nonce for a session.
func (s *Store) IssueNonce(ctx context.Context, sid string) (string, error) {
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return "", err
	}
	n := NewID("n")
	if err := s.b.Set(ctx, nonceKey(n, ""), mustJSON(nonceRecord{SID: sid, IssuedAt: s.now()}), s.opt.NonceTTL); err != nil {
		return "", err
	}
	return n, s.b.AddMembers(ctx, sessKey(sid, ":nonces"), ttl, n)
}

// SetFollowUpNonce records the nonce issued in the answer to a stored payload, so that a repeated
// send of that payload is answered with the same one.
func (s *Store) SetFollowUpNonce(ctx context.Context, sid, payloadID, nonce string) error {
	return s.b.Set(ctx, sessKey(sid, ":next:"+part(payloadID)), []byte(nonce), s.opt.NonceTTL)
}

// FollowUpNonce returns the nonce issued in the answer to a stored payload.
func (s *Store) FollowUpNonce(ctx context.Context, sid, payloadID string) (string, bool, error) {
	v, ok, err := s.b.Get(ctx, sessKey(sid, ":next:"+part(payloadID)))
	return string(v), ok, err
}

// NonceSession resolves a nonce that can still add evidence to the session it was issued to: one
// that is issued, not expired, not yet used by a payload and not closed by the server
// (NonceInfo.Open). Bundles name closed nonces only, so nothing taken from a bundle resolves here.
func (s *Store) NonceSession(ctx context.Context, nonce string) (string, bool, error) {
	st, ok, err := s.NonceState(ctx, nonce)
	if err != nil || !ok || !st.Open() {
		return "", false, err
	}
	return st.SID, true, nil
}

// ProbeWindow is how long after its issue a page nonce admits probe observations (W4's stun,
// dnsauth and cssprobe). A page fires its probes while it loads, so a nonce found later, in a
// bundle or anywhere else, records nothing.
//
// The window also bounds how long probe evidence waits for a payload. A nonce that took
// observations and that no payload used is closed by the server once the window and
// LateObservationGrace are over (closeProbed): it can then never claim a payload, so its
// observations enter the session's bundle, long before the shortest retention ends.
const ProbeWindow = 10 * time.Minute

// LateObservationGrace is how long an observation may take from the probe that received it to
// ObserveNonce. Probe modules write through queues, so an observation received just before its
// nonce closed may arrive just after. It is accepted when its At, the time the probe received it
// on the server's clock, lies before the moment the nonce closed.
const LateObservationGrace = 10 * time.Second

// ProbeNonce implements Recorder: the session of a nonce that ObserveNonce may still take an
// observation for. That is an open nonce until ProbeWindow after its issue, and LateObservationGrace
// longer for an observation received before the window ended; and a nonce that a payload used, for
// LateObservationGrace after its use, for an observation received before it. ObserveNonce decides
// each observation by its At, so the rule lives in one place (admits).
func (s *Store) ProbeNonce(ctx context.Context, nonce string) (string, bool, error) {
	st, ok, err := s.NonceState(ctx, nonce)
	if err != nil || !ok {
		return "", false, err
	}
	now := s.now()
	switch {
	case st.Open() && now.Before(st.IssuedAt.Add(ProbeWindow+LateObservationGrace)):
	case st.UsedBy != "" && !st.ClosedAt.IsZero() && now.Before(st.ClosedAt.Add(LateObservationGrace)):
	default:
		return "", false, nil
	}
	return st.SID, true, nil
}

// NonceInfo is what the store knows about a page nonce.
type NonceInfo struct {
	// SID is the session the nonce was issued to or used by.
	SID string
	// Issued is true while the issued record lives (NonceTTL); IssuedAt is then its issue time.
	Issued   bool
	IssuedAt time.Time
	// UsedBy is the payload that consumed the nonce, or "".
	UsedBy string
	// Closed reports a nonce the server closed without a payload: its probe window ended with
	// observations recorded and no payload sent.
	Closed bool
	// ClosedAt is when the payload used the nonce or the server closed it; zero while it is open
	// and for records written before the time was kept.
	ClosedAt time.Time
}

// Open reports whether the nonce can still add evidence: issued, not consumed and not closed.
func (n NonceInfo) Open() bool { return n.Issued && n.UsedBy == "" && !n.Closed }

// A nonce's ":use" key holds what closed it, "sid\npayloadId\ntime": the payload that consumed it,
// or an empty payloadId for a nonce the server closed without one. Either way the nonce never
// claims another payload. The key is written once (SetNX), so a payload and a close never both win.
func useRecord(sid, payloadID string, at time.Time) []byte {
	return []byte(sid + "\n" + payloadID + "\n" + at.UTC().Format(time.RFC3339Nano))
}

// parseUse reads a ":use" value. A value without the time is from before it was kept.
func parseUse(v []byte) (sid, payloadID string, at time.Time, closed bool) {
	parts := strings.SplitN(string(v), "\n", 3)
	sid = parts[0]
	if len(parts) > 1 {
		payloadID = parts[1]
	}
	if len(parts) > 2 {
		at, _ = time.Parse(time.RFC3339Nano, parts[2])
	}
	return sid, payloadID, at, payloadID == ""
}

// NonceState returns what the store knows about a nonce: its issued record and what closed it. A
// closed nonce is known for as long as its session; an unused one expires after NonceTTL.
func (s *Store) NonceState(ctx context.Context, nonce string) (NonceInfo, bool, error) {
	rec, issued, err := getJSON[nonceRecord](ctx, s.b, nonceKey(nonce, ""))
	if err != nil {
		return NonceInfo{}, false, err
	}
	info := NonceInfo{SID: rec.SID, Issued: issued, IssuedAt: rec.IssuedAt}
	use, used, err := s.b.Get(ctx, nonceKey(nonce, ":use"))
	if err != nil {
		return NonceInfo{}, false, err
	}
	if used {
		info.SID, info.UsedBy, info.ClosedAt, info.Closed = parseUse(use)
	}
	if info.Closed {
		// A nonce the server closed takes one late payload from the session's cookie holder.
		late, ok, err := s.b.Get(ctx, nonceKey(nonce, ":late"))
		if err != nil {
			return NonceInfo{}, false, err
		}
		if ok {
			_, info.UsedBy, _, _ = parseUse(late)
		}
	}
	return info, issued || used, nil
}

// Claim is the outcome of ClaimPayload.
type Claim int

const (
	// Claimed means the payload is new: store it, then CommitSegment or ReleasePayload.
	Claimed Claim = iota
	// Duplicate means (sid, payloadId) was already accepted: answer 200 duplicate.
	Duplicate
	// NonceReused means the nonce was used by another payload or session: answer 409.
	NonceReused
	// NonceUnknown means the nonce was never issued (only when issued nonces are required).
	NonceUnknown
	// InFlight means another request holds a live claim on (sid, payloadId) and has not stored the
	// payload yet. It is not a duplicate: that request may still fail. Answer it as retryable.
	InFlight
)

// Values of a payload claim key.
var (
	claimPending = []byte("pending")
	claimStored  = []byte("stored")
)

// ErrClaimLost reports a commit whose claim expired or was released before it.
var ErrClaimLost = errors.New("store: the payload claim expired or was released before the commit")

// claimState maps the value of an existing claim key to the answer for another request.
func claimState(v []byte) Claim {
	if bytes.Equal(v, claimStored) {
		return Duplicate
	}
	return InFlight
}

func (c Claim) String() string {
	switch c {
	case Claimed:
		return "claimed"
	case Duplicate:
		return "duplicate"
	case NonceReused:
		return "nonce-reused"
	case NonceUnknown:
		return "nonce-unknown"
	case InFlight:
		return "in-flight"
	}
	return "claim(" + strconv.Itoa(int(c)) + ")"
}

// ClaimPayload implements idempotent ingest (dedup layer 3): each (sid, payloadId) is accepted
// once, and a nonce may be reused only by retries of the same payload. Every step is a single
// atomic backend operation, so concurrent duplicates (fetch and sendBeacon) are safe.
//
// A session that is gone takes no payload: ErrSessionClosed.
//
// A Claimed payload is pending for ClaimLease: store it, then CommitSegment, or ReleasePayload
// when storing fails. A pending claim answers other requests InFlight, not Duplicate, and one
// whose holder vanished expires, so a payload is never acknowledged before it is stored.
func (s *Store) ClaimPayload(ctx context.Context, sid, payloadID, nonce string, requireIssued bool) (Claim, error) {
	return s.claimPayload(ctx, sid, payloadID, nonce, requireIssued, false)
}

// ClaimPayloadFromHolder is ClaimPayload with an issued nonce for a request that carries the
// session's own cookie. Such a request may also use a nonce that the server closed when its probe
// window ended (closeProbed): that nonce still takes one payload, its late one, until it expires
// (NonceTTL) or its session ends, and the payload joins the observations sealed under it. A
// bundle names such a nonce and never holds the cookie, but a browser attaches the cookie to a
// request that another site makes: the caller checks that the request comes from a page of its
// own, so that nobody holding a bundle can use the nonce.
func (s *Store) ClaimPayloadFromHolder(ctx context.Context, sid, payloadID, nonce string) (Claim, error) {
	return s.claimPayload(ctx, sid, payloadID, nonce, true, true)
}

func (s *Store) claimPayload(ctx context.Context, sid, payloadID, nonce string, requireIssued, holder bool) (Claim, error) {
	pkey := sessKey(sid, ":payload:"+part(payloadID))
	if v, ok, err := s.b.Get(ctx, pkey); err != nil {
		return 0, err
	} else if ok {
		return claimState(v), nil
	}
	var probeEnd time.Time
	if requireIssued {
		rec, ok, err := getJSON[nonceRecord](ctx, s.b, nonceKey(nonce, ""))
		if err != nil {
			return 0, err
		}
		if !ok {
			return NonceUnknown, nil
		}
		if rec.SID != sid {
			return NonceReused, nil
		}
		probeEnd = rec.IssuedAt.Add(ProbeWindow)
	}
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return 0, err
	}
	c, created, err := s.claimWith(ctx, sid, payloadID, nonce, probeEnd, ttl, holder)
	// The session may have been deleted since its nonce was read, and nothing of one may stay,
	// whatever came of the claim, and also when its request goes away.
	kept := context.WithoutCancel(ctx)
	live, serr := true, error(nil)
	if _, live, serr = s.Session(kept, sid); serr == nil && !live {
		return 0, errors.Join(ErrSessionClosed, s.dropNonce(kept, sid, nonce, pkey))
	}
	if err = errors.Join(err, serr); err != nil && created {
		// Claimed comes only with a nil error: drop the claim so that a retry can take it.
		_, rerr := s.b.CompareAndDelete(ctx, pkey, claimPending)
		err = errors.Join(err, rerr)
	}
	if err != nil {
		return 0, err
	}
	return c, nil
}

// claimWith claims a payload with its nonce, and reports whether it made the claim itself.
func (s *Store) claimWith(ctx context.Context, sid, payloadID, nonce string, probeEnd time.Time, ttl time.Duration, holder bool) (c Claim, created bool, err error) {
	if c, err := s.useNonce(ctx, sid, payloadID, nonce, probeEnd, ttl, holder); err != nil || c != Claimed {
		return c, false, err
	}
	pkey := sessKey(sid, ":payload:"+part(payloadID))
	if created, err = s.b.SetNX(ctx, pkey, claimPending, s.opt.ClaimLease); err != nil {
		return 0, false, err
	}
	if !created {
		v, ok, err := s.b.Get(ctx, pkey)
		if err != nil || !ok { // released or expired meanwhile: still in flight for this request
			return InFlight, false, err
		}
		return claimState(v), false, nil
	}
	return Claimed, true, s.b.AddMembers(ctx, sessKey(sid, ":nonces"), ttl, nonce)
}

// dropNonce takes back what was written with a nonce, for a session that is gone, and the other
// keys that were. The nonce goes whole: the deletion may still have to read the session's nonces,
// and does not find this one any more.
func (s *Store) dropNonce(ctx context.Context, sid, nonce string, other ...string) error {
	if st, _, err := s.NonceState(ctx, nonce); err != nil {
		return err
	} else if st.SID != "" && st.SID != sid { // another session's, for which nothing was written
		return s.del(ctx, other)
	}
	series, err := s.seriesKeys(ctx, nonce)
	if err != nil {
		return err
	}
	keys := append(nonceKeys(nonce), other...)
	if len(series) > 1 { // more than the key of their names
		keys = append(keys, series...)
	}
	if err := s.b.Del(ctx, keys...); err != nil {
		return err
	}
	return s.b.RemoveMembers(ctx, sessKey(sid, ":nonces"), nonce)
}

// nonceKeys returns the keys of a nonce, but those of its series.
func nonceKeys(nonce string) []string {
	return []string{nonceKey(nonce, ""), nonceKey(nonce, ":obs"), nonceKey(nonce, ":use"), nonceKey(nonce, ":late"), nonceKey(nonce, ":obscount"), nonceKey(nonce, ":obsbytes")}
}

// useNonce binds a nonce to a payload, once: Claimed when this payload holds the nonce (now, or
// from an earlier attempt), NonceReused when another payload does, NonceUnknown when the server
// closed it. probeEnd is the end of the nonce's probe window (zero for a replayed nonce, which was
// never issued). A nonce whose window and grace are over and that took observations is closed
// here instead of used, exactly as a reseal closes it: its observations may be in a bundle already.
// For the session's cookie holder, a closed nonce then takes its one late payload (useLate).
func (s *Store) useNonce(ctx context.Context, sid, payloadID, nonce string, probeEnd time.Time, ttl time.Duration, holder bool) (Claim, error) {
	ukey := nonceKey(nonce, ":use")
	for attempt := 0; attempt < 3; attempt++ {
		existing, ok, err := s.b.Get(ctx, ukey)
		if err != nil {
			return 0, err
		}
		if ok {
			usedSID, usedBy, _, closed := parseUse(existing)
			switch {
			case closed && holder && usedSID == sid:
				return s.useLate(ctx, sid, payloadID, nonce, ttl)
			case closed:
				return NonceUnknown, nil
			case usedSID == sid && usedBy == payloadID:
				return Claimed, nil // a retry of the same payload
			}
			return NonceReused, nil
		}
		now := s.now()
		value, closing := useRecord(sid, payloadID, now), false
		if !probeEnd.IsZero() && !now.Before(probeEnd.Add(LateObservationGrace)) {
			if closing, err = s.observed(ctx, nonce); err != nil {
				return 0, err
			}
			if closing {
				value = useRecord(sid, "", now)
			}
		}
		set, err := s.b.SetNX(ctx, ukey, value, ttl)
		switch {
		case err != nil:
			return 0, err
		case set && closing && holder:
			return s.useLate(ctx, sid, payloadID, nonce, ttl)
		case set && closing:
			return NonceUnknown, nil
		case set:
			return Claimed, nil
		}
		// Another request bound or closed the nonce meanwhile: read what it wrote.
	}
	return 0, errors.New("store: nonce binding keeps expiring")
}

// useLate binds a nonce that the server closed to its one late payload, once: Claimed when this
// payload holds it (now, or from an earlier attempt), NonceReused when another payload does.
func (s *Store) useLate(ctx context.Context, sid, payloadID, nonce string, ttl time.Duration) (Claim, error) {
	lkey := nonceKey(nonce, ":late")
	set, err := s.b.SetNX(ctx, lkey, useRecord(sid, payloadID, s.now()), ttl)
	if err != nil {
		return 0, err
	}
	if set {
		return Claimed, nil
	}
	v, ok, err := s.b.Get(ctx, lkey)
	if err != nil || !ok {
		return InFlight, err // gone meanwhile: the session was deleted, or the record expired
	}
	if usedSID, usedBy, _, _ := parseUse(v); usedSID == sid && usedBy == payloadID {
		return Claimed, nil // a retry of the same payload
	}
	return NonceReused, nil
}

// observed reports whether a nonce holds probe observations.
func (s *Store) observed(ctx context.Context, nonce string) (bool, error) {
	v, ok, err := s.b.Get(ctx, nonceKey(nonce, ":obscount"))
	if err != nil || !ok {
		return false, err
	}
	n, _ := strconv.ParseInt(string(v), 10, 64)
	return n > 0, nil
}

// closeProbed closes an open nonce whose probe window and grace are over and that holds
// observations, so that a bundle may name it: from then on it claims no payload and takes no
// observation. It reports the state after the attempt; a payload that claimed the nonce at the
// same moment wins, and the nonce is closed by it instead. One whose session has gone meanwhile
// goes too (ErrSessionClosed).
func (s *Store) closeProbed(ctx context.Context, nonce string, st NonceInfo) (NonceInfo, error) {
	now := s.now()
	if !st.Open() || now.Before(st.IssuedAt.Add(ProbeWindow+LateObservationGrace)) {
		return st, nil
	}
	ttl, err := s.sessionTTL(ctx, st.SID)
	if err != nil {
		return st, err
	}
	_, err = s.b.SetNX(ctx, nonceKey(nonce, ":use"), useRecord(st.SID, "", now), ttl)
	kept := context.WithoutCancel(ctx) // as in claimPayload
	if _, live, serr := s.Session(kept, st.SID); serr == nil && !live {
		return NonceInfo{}, errors.Join(ErrSessionClosed, s.dropNonce(kept, st.SID, nonce))
	} else if err = errors.Join(err, serr); err != nil {
		return st, err
	}
	st, _, err = s.NonceState(ctx, nonce)
	return st, err
}

// SettleNonce returns what the store knows about a nonce after closing it when that is due
// (closeProbed). A request that names a nonce is answered from it, so it finds the state that a
// payload's claim or a reseal would find at the same moment. It knows no nonce of a session that is
// gone.
func (s *Store) SettleNonce(ctx context.Context, nonce string) (NonceInfo, bool, error) {
	st, ok, err := s.NonceState(ctx, nonce)
	if err != nil || !ok || !st.Open() {
		return st, ok, err
	}
	if has, err := s.observed(ctx, nonce); err != nil || !has {
		return st, true, err
	}
	if st, err = s.closeProbed(ctx, nonce, st); errors.Is(err, ErrSessionClosed) {
		return NonceInfo{}, false, nil
	}
	return st, true, err
}

// PayloadClaim returns what a request that sends a payload again finds: Duplicate or InFlight. ok
// is false for a payload that no request claimed.
func (s *Store) PayloadClaim(ctx context.Context, sid, payloadID string) (c Claim, ok bool, err error) {
	v, ok, err := s.b.Get(ctx, sessKey(sid, ":payload:"+part(payloadID)))
	if err != nil || !ok {
		return 0, false, err
	}
	return claimState(v), true, nil
}

// ReleasePayload forgets a pending claim whose payload could not be stored, so that a retry
// succeeds. A committed claim stays: forgetting it would let a retry store a second segment.
func (s *Store) ReleasePayload(ctx context.Context, sid, payloadID string) error {
	_, err := s.b.CompareAndDelete(ctx, sessKey(sid, ":payload:"+part(payloadID)), claimPending)
	return err
}

// CommitSegment records a claimed payload as the session's next bundle segment. The segment is
// appended and the claim marked stored in one atomic step. A commit that failed, or that reported
// an error after taking effect, can be repeated: it then finds the claim stored and appends
// nothing, so one payloadId never has two segments. ErrClaimLost means the claim expired or was
// released first; nothing was appended.
func (s *Store) CommitSegment(ctx context.Context, sid string, seg Segment) error {
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return err
	}
	pkey := sessKey(sid, ":payload:"+part(seg.PayloadID))
	ok, cur, err := s.b.SwapAppend(ctx, pkey, claimPending, claimStored, ttl, sessKey(sid, ":segments"), ttl, mustJSON(seg))
	switch {
	case err != nil:
		return err
	case ok, bytes.Equal(cur, claimStored):
		return nil
	}
	return ErrClaimLost
}

// Segments returns the session's accepted payloads in arrival order.
func (s *Store) Segments(ctx context.Context, sid string) ([]Segment, error) {
	return listJSON[Segment](ctx, s.b, sessKey(sid, ":segments"))
}

// Blob outcomes record what became of the blobs that a session's payloads declare. A payload may
// be accepted before the uploads it declares, so the store keeps, per session, the blobs it holds
// for the session (received) and those an upload was refused for (rejected). The bundle lists
// every declared blob that was not received in its manifest's missingBlobs.

// MarkBlobsReceived records that blobs declared by a session's payloads are stored for it. A
// received blob stays received: a bundle never loses a file.
func (s *Store) MarkBlobsReceived(ctx context.Context, sid string, digests ...string) error {
	return s.markBlobs(ctx, sid, ":blobs-received", digests)
}

// MarkBlobRejected records that an upload of a blob was refused for a session: it did not have the
// declared size, did not hash to its digest, or was too large. An upload that brings the blob
// later makes it received.
func (s *Store) MarkBlobRejected(ctx context.Context, sid, digest string) error {
	return s.markBlobs(ctx, sid, ":blobs-rejected", []string{digest})
}

func (s *Store) markBlobs(ctx context.Context, sid, suffix string, digests []string) error {
	if len(digests) == 0 {
		return nil
	}
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return err
	}
	return s.b.AddMembers(ctx, sessKey(sid, suffix), ttl, digests...)
}

// BlobOutcomes returns the blobs recorded as received for a session, and those whose upload was
// refused and that no later upload brought.
func (s *Store) BlobOutcomes(ctx context.Context, sid string) (received, rejected map[string]bool, err error) {
	got, err := s.b.Members(ctx, sessKey(sid, ":blobs-received"))
	if err != nil {
		return nil, nil, err
	}
	refused, err := s.b.Members(ctx, sessKey(sid, ":blobs-rejected"))
	if err != nil {
		return nil, nil, err
	}
	received, rejected = make(map[string]bool, len(got)), map[string]bool{}
	for _, d := range got {
		received[d] = true
	}
	for _, d := range refused {
		if !received[d] {
			rejected[d] = true
		}
	}
	return received, rejected, nil
}

// BlobOutcome is BlobOutcomes for one blob.
func (s *Store) BlobOutcome(ctx context.Context, sid, digest string) (received, rejected bool, err error) {
	if received, err = s.b.HasMember(ctx, sessKey(sid, ":blobs-received"), digest); err != nil || received {
		return received, false, err
	}
	rejected, err = s.b.HasMember(ctx, sessKey(sid, ":blobs-rejected"), digest)
	return false, rejected, err
}

// OpenConn implements Recorder.
func (s *Store) OpenConn(ctx context.Context, c Conn) error {
	if c.ID == "" {
		return errors.New("store: connection without id")
	}
	if c.AcceptedAt.IsZero() {
		c.AcceptedAt = s.now()
	}
	return s.b.Set(ctx, connKey(c.ID, ""), mustJSON(c), s.opt.ConnTTL)
}

// connTTL is the lifetime of a connection's keys: until the latest end of the sessions it is
// bound to (recorded by BindConn), and ConnTTL while it is unbound.
func (s *Store) connTTL(ctx context.Context, connID string) (time.Duration, error) {
	deadline, bound, err := s.connDeadline(ctx, connID)
	if err != nil || !bound {
		return s.opt.ConnTTL, err
	}
	return max(deadline.Sub(s.now()), s.opt.ConnTTL), nil
}

// connDeadline returns when a bound connection's keys expire.
func (s *Store) connDeadline(ctx context.Context, connID string) (time.Time, bool, error) {
	v, bound, err := s.b.Get(ctx, connKey(connID, ":bound"))
	if err != nil || !bound {
		return time.Time{}, false, err
	}
	t, err := time.Parse(time.RFC3339Nano, string(v))
	if err != nil {
		return s.now().Add(s.evidenceTTL()), true, nil
	}
	return t, true, nil
}

// AddCapture implements Recorder. A connection takes MaxConnCaptures captures whose records take
// MaxConnCaptureBytes, each with at most MaxCaptureBytes of content; past that it answers
// ErrConnFull and counts the capture (ConnRecord.Dropped).
func (s *Store) AddCapture(ctx context.Context, connID, kind, mediaType string, content []byte, meta any) (_ Capture, err error) {
	if !kindRE.MatchString(kind) {
		return Capture{}, fmt.Errorf("store: invalid capture kind %q", kind)
	}
	c := Capture{Kind: kind, SHA256: Digest(content), MediaType: mediaType, Bytes: int64(len(content)), At: s.now()}
	if meta != nil {
		var err error
		if c.Meta, err = canonjson.Marshal(meta); err != nil {
			return Capture{}, fmt.Errorf("store: encode capture meta: %w", err)
		}
	}
	record := mustJSON(c)
	ttl, err := s.connTTL(ctx, connID)
	if err != nil {
		return Capture{}, err
	}
	defer s.catchUp(ctx, connID, ttl, &err)
	if len(content) > MaxCaptureBytes {
		return Capture{}, s.dropConn(ctx, connID, "", ttl)
	}
	switch over, err := s.charge(ctx, ttl,
		budget{connKey(connID, ":capcount"), 1, MaxConnCaptures},
		budget{connKey(connID, ":capbytes"), int64(len(record)), MaxConnCaptureBytes}); {
	case err != nil:
		return Capture{}, err
	case over >= 0:
		return Capture{}, s.dropConn(ctx, connID, "", ttl)
	}
	if _, err := s.blobs.Put(ctx, content); err != nil {
		return Capture{}, err
	}
	return c, s.b.Append(ctx, connKey(connID, ":captures"), ttl, record)
}

// DropCaptures takes away the captures of a connection that no session uses, and counts them among
// those that it dropped (ConnRecord.Dropped). It reports false for one that a session does use:
// what its bundle holds stays.
func (s *Store) DropCaptures(ctx context.Context, connID string) (_ bool, err error) {
	if n, err := s.b.CountMembers(ctx, connKey(connID, ":refs")); err != nil || n > 0 {
		return false, err
	}
	captures, err := s.b.List(ctx, connKey(connID, ":captures"))
	if err != nil || len(captures) == 0 {
		return err == nil, err
	}
	ttl, err := s.connTTL(ctx, connID)
	if err != nil {
		return false, err
	}
	defer s.catchUp(ctx, connID, ttl, &err)
	if _, err := s.b.IncrBy(ctx, connKey(connID, ":dropped"), int64(len(captures)), ttl); err != nil {
		return false, err
	}
	return true, s.b.Del(ctx, connKey(connID, ":captures"))
}

// RefuseCapture counts a capture of a connection that is not stored (ConnRecord.Dropped).
func (s *Store) RefuseCapture(ctx context.Context, connID string) (err error) {
	ttl, err := s.connTTL(ctx, connID)
	if err != nil {
		return err
	}
	defer s.catchUp(ctx, connID, ttl, &err)
	_, err = s.b.Incr(ctx, connKey(connID, ":dropped"), ttl)
	return err
}

// catchUp extends a connection's keys again when BindConn kept them longer while a write set them
// to ttl, which it read before (review round 1 of #128: a capture stored apart from the requests
// of its connection, such as HTTP/3 SETTINGS, could otherwise cut a bound connection back to
// ConnTTL). A write of a connection that was already bound read its deadline, and costs one read.
// err is the write's: catchUp joins its own error to it, and leaves it alone when it has none (so
// that ErrConnFull stays comparable).
func (s *Store) catchUp(ctx context.Context, connID string, ttl time.Duration, err *error) {
	deadline, bound, gerr := s.connDeadline(ctx, connID)
	if gerr == nil && bound && deadline.Sub(s.now()) > ttl {
		gerr = s.keepConn(ctx, connID, deadline, "")
	}
	if gerr != nil {
		*err = errors.Join(*err, gerr)
	}
}

// dropConn counts a capture (kind "") or an observation of a kind that a connection's budgets
// refused, and returns ErrConnFull.
func (s *Store) dropConn(ctx context.Context, connID, kind string, ttl time.Duration) error {
	_, err := s.b.Incr(ctx, connKey(connID, ":dropped"), ttl)
	if err == nil && kind != "" {
		if _, err = s.b.Incr(ctx, connKey(connID, ":dropped:"+kind), ttl); err == nil {
			err = s.b.AddMembers(ctx, connKey(connID, ":dropped-kinds"), ttl, kind)
		}
	}
	if err != nil {
		return errors.Join(ErrConnFull, err)
	}
	return ErrConnFull
}

var kindRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

// prepare validates an observation and writes its data in canonical JSON, as the bundle does.
func (s *Store) prepare(obs Observation) (Observation, error) {
	if !kindRE.MatchString(obs.Kind) || obs.Kind == "connections" { // network/connections.jsonl is the index
		return obs, fmt.Errorf("store: invalid observation kind %q", obs.Kind)
	}
	trimmed := bytes.TrimLeft(obs.Data, " \t\r\n")
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return obs, errors.New("store: observation data must be a JSON object")
	}
	// The bundle writes it inside records a few levels deep.
	if err := canonjson.CheckDepth(obs.Data, MaxObservationDepth); err != nil {
		return obs, fmt.Errorf("store: observation data: %w", err)
	}
	data, err := canonjson.Canonicalize(obs.Data)
	if err != nil {
		return obs, fmt.Errorf("store: observation data: %w", err)
	}
	obs.Data = data
	if obs.At.IsZero() {
		obs.At = s.now()
	}
	obs.At = obs.At.UTC()
	return obs, nil
}

// ObserveConn implements Recorder. A connection takes MaxConnObservations observations of
// MaxConnObservationBytes in all, each at most MaxObservationBytes; past that it answers
// ErrConnFull and counts the observation (ConnRecord.Dropped).
func (s *Store) ObserveConn(ctx context.Context, connID string, obs Observation) (err error) {
	obs, err = s.prepare(obs)
	if err != nil {
		return err
	}
	obs.ConnID = connID
	record := mustJSON(obs)
	size := int64(len(record))
	ttl, err := s.connTTL(ctx, connID)
	if err != nil {
		return err
	}
	defer s.catchUp(ctx, connID, ttl, &err)
	if size > MaxObservationBytes {
		return s.dropConn(ctx, connID, obs.Kind, ttl)
	}
	switch over, err := s.charge(ctx, ttl,
		budget{connKey(connID, ":obscount"), 1, MaxConnObservations},
		budget{connKey(connID, ":obsbytes"), size, MaxConnObservationBytes}); {
	case err != nil:
		return err
	case over >= 0:
		return s.dropConn(ctx, connID, obs.Kind, ttl)
	}
	if err := s.b.Append(ctx, connKey(connID, ":obs"), ttl, record); err != nil {
		return errors.Join(err, s.refund(ctx, ttl, []budget{
			{connKey(connID, ":obscount"), 1, MaxConnObservations},
			{connKey(connID, ":obsbytes"), size, MaxConnObservationBytes},
		}))
	}
	return nil
}

// ErrConnGone reports a connection whose record expired (it stayed unbound for longer than
// ConnTTL) before it could be bound, or one of whose captures is gone. It is not bound.
var ErrConnGone = errors.New("store: the connection record expired before it was bound")

// BindConn implements Recorder. It is idempotent; the front server calls it once per connection
// and session. The connection's keys then live as long as the longest-kept session it serves.
//
// A session joins a connection, and the last one that leaves deletes it, each in one atomic step
// (Backend.AddMemberIf, RemoveLastMember): a connection that is gone answers ErrConnGone, and one
// that a session joined stays. Around that step, the session notes first that it may have joined
// (":binding"), so that deleting it leaves the connection whatever step failed, and lists the
// connection last, once its keys are kept: a session that lists a connection whose record expired
// could never be sealed again (SessionConns). A client that goes away stops none of it. A session
// that is unknown joins nothing, and one that was deleted meanwhile leaves again:
// ErrSessionClosed.
func (s *Store) BindConn(ctx context.Context, connID, sid string) error {
	ctx = context.WithoutCancel(ctx)
	if _, ok, err := s.Session(ctx, sid); err != nil {
		return err
	} else if !ok {
		return ErrSessionClosed
	}
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return err
	}
	conn, ok, err := getJSON[Conn](ctx, s.b, connKey(connID, ""))
	if err != nil {
		return err
	} else if !ok {
		return ErrConnGone
	}
	// The session is about to reference the connection's captures, which may be older than any
	// blob of its own: touch them, so that a blob collection already under way keeps them. A
	// capture that is gone leaves the connection unbound, so no bundle names a missing file.
	captures, err := listJSON[Capture](ctx, s.b, connKey(connID, ":captures"))
	if err != nil {
		return err
	}
	digests := make([]string, len(captures))
	for i, c := range captures {
		digests[i] = c.SHA256
	}
	if missing, err := s.blobs.Touch(ctx, digests...); err != nil {
		return err
	} else if len(missing) > 0 {
		return fmt.Errorf("%w: its capture %s is gone", ErrConnGone, missing[0])
	}
	if err := s.b.AddMembers(ctx, sessKey(sid, ":binding"), ttl, connID); err != nil {
		return err
	}
	err = s.joinConn(ctx, connID, sid, ttl)
	if err == nil && conn.Transport == "tcp" {
		err = s.b.Set(ctx, sessKey(sid, ":tcp"), []byte("1"), ttl)
	}
	// DeleteSession marks the session and then leaves every connection that the session noted: it
	// found this one, or this finds the session marked or gone.
	if _, live, serr := s.Session(ctx, sid); serr != nil {
		return errors.Join(err, serr)
	} else if live {
		return err
	}
	return errors.Join(ErrSessionClosed, s.unbindConn(ctx, connID, sid), s.b.Del(ctx, sessKey(sid, ":tcp")))
}

// HasTCPConn reports whether a connection over TCP was bound to a session (BindConn).
func (s *Store) HasTCPConn(ctx context.Context, sid string) (bool, error) {
	_, ok, err := s.b.Get(ctx, sessKey(sid, ":tcp"))
	return ok, err
}

// joinConn makes a session one of a connection's, unless the connection is gone.
func (s *Store) joinConn(ctx context.Context, connID, sid string, ttl time.Duration) error {
	joined, err := s.b.AddMemberIf(ctx, connKey(connID, ""), connKey(connID, ":refs"), sid, ttl)
	if err != nil {
		return err
	}
	if !joined {
		return ErrConnGone
	}
	if err := s.keepConn(ctx, connID, s.now().Add(ttl), sid); err != nil {
		return err
	}
	return s.b.AddMembers(ctx, sessKey(sid, ":conns"), ttl, connID)
}

// unbindConn takes back what BindConn wrote for a session that is gone.
func (s *Store) unbindConn(ctx context.Context, connID, sid string) error {
	if err := s.leaveConn(ctx, connID, sid); err != nil {
		return err
	}
	for _, set := range []string{":conns", ":binding"} {
		if err := s.b.RemoveMembers(ctx, sessKey(sid, set), connID); err != nil {
			return err
		}
	}
	if _, ok, err := s.b.Get(ctx, connKey(connID, "")); err != nil || ok {
		return err
	}
	// The connection went with the session, while its keys were being kept.
	keys, err := s.connKeys(ctx, connID)
	if err != nil {
		return err
	}
	return s.b.Del(ctx, keys...)
}

// leaveConn takes a session that is being deleted out of a connection's sessions, and deletes the
// connection when it was the last one.
func (s *Store) leaveConn(ctx context.Context, connID, sid string) error {
	if err := s.b.RemoveMembers(ctx, connKey(connID, ":sids"), sid); err != nil {
		return err
	}
	keys, err := s.connKeys(ctx, connID)
	if err != nil {
		return err
	}
	_, err = s.b.RemoveLastMember(ctx, connKey(connID, ":refs"), sid, keys...)
	return err
}

// keepConn extends a connection's keys to deadline (never shortening them) and, when sid is not
// empty, records it among the connection's sessions.
func (s *Store) keepConn(ctx context.Context, connID string, deadline time.Time, sid string) error {
	if cur, ok, err := s.connDeadline(ctx, connID); err != nil {
		return err
	} else if ok && cur.After(deadline) {
		deadline = cur
	}
	ttl := deadline.Sub(s.now())
	if sid != "" {
		if err := s.listSession(ctx, connID, sid, ttl); err != nil {
			return err
		}
	}
	if err := s.b.Set(ctx, connKey(connID, ":bound"), []byte(deadline.Format(time.RFC3339Nano)), ttl); err != nil {
		return err
	}
	keys, err := s.connKeys(ctx, connID)
	if err != nil {
		return err
	}
	for _, key := range keys { // ":bound" among them, written just now
		if err := s.b.Expire(ctx, key, ttl); err != nil {
			return err
		}
	}
	return nil
}

// connSuffixes are the keys of a connection besides ":bound" and the counts of the observations it
// dropped, one per kind.
var connSuffixes = []string{"", ":captures", ":capcount", ":capbytes", ":obs", ":obscount", ":obsbytes", ":dropped", ":dropped-kinds", ":refs", ":sids", ":sids-full"}

// connKeys returns every key of a connection.
func (s *Store) connKeys(ctx context.Context, connID string) ([]string, error) {
	kinds, err := s.b.Members(ctx, connKey(connID, ":dropped-kinds"))
	if err != nil {
		return nil, err
	}
	keys := []string{connKey(connID, ":bound")}
	for _, suffix := range connSuffixes {
		keys = append(keys, connKey(connID, suffix))
	}
	for _, kind := range kinds {
		keys = append(keys, connKey(connID, ":dropped:"+kind))
	}
	return keys, nil
}

// MaxConnSessions bounds the sessions that a connection lists (network/connections.jsonl). A
// keep-alive connection may carry many page loads; past this many it notes that it served more
// (ConnRecord.SessionsOmitted) instead of listing them. It still counts every one (":refs"), and
// lives until the last of them is deleted (DeleteSession).
const MaxConnSessions = 64

// listSession lists sid among the sessions of a connection while it lists fewer than
// MaxConnSessions.
func (s *Store) listSession(ctx context.Context, connID, sid string, ttl time.Duration) error {
	listed, err := s.b.Members(ctx, connKey(connID, ":sids"))
	if err != nil {
		return err
	}
	if len(listed) < MaxConnSessions || slices.Contains(listed, sid) {
		return s.b.AddMembers(ctx, connKey(connID, ":sids"), ttl, sid)
	}
	return s.b.Set(ctx, connKey(connID, ":sids-full"), []byte("1"), ttl)
}

// ConnRecord returns a connection with its captures, observations and sessions.
func (s *Store) ConnRecord(ctx context.Context, connID string) (ConnRecord, bool, error) {
	c, ok, err := getJSON[Conn](ctx, s.b, connKey(connID, ""))
	if err != nil || !ok {
		return ConnRecord{}, ok, err
	}
	rec := ConnRecord{Conn: c}
	if rec.Captures, err = listJSON[Capture](ctx, s.b, connKey(connID, ":captures")); err != nil {
		return rec, false, err
	}
	if rec.Observations, err = listJSON[Observation](ctx, s.b, connKey(connID, ":obs")); err != nil {
		return rec, false, err
	}
	if rec.Sessions, err = s.b.Members(ctx, connKey(connID, ":sids")); err != nil {
		return rec, false, err
	}
	slices.Sort(rec.Sessions)
	if rec.Sessions == nil {
		rec.Sessions = []string{}
	}
	if _, rec.SessionsOmitted, err = s.b.Get(ctx, connKey(connID, ":sids-full")); err != nil {
		return rec, false, err
	}
	if v, ok, err := s.b.Get(ctx, connKey(connID, ":dropped")); err != nil {
		return rec, false, err
	} else if ok {
		rec.Dropped, _ = strconv.ParseInt(string(v), 10, 64)
		if rec.DroppedObservations, err = s.droppedByKind(ctx, func(suffix string) string { return connKey(connID, suffix) }); err != nil {
			return rec, false, err
		}
	}
	return rec, true, nil
}

// SessionConnCount returns how many connections are bound to a session.
func (s *Store) SessionConnCount(ctx context.Context, sid string) (int, error) {
	return s.b.CountMembers(ctx, sessKey(sid, ":conns"))
}

// ConnBound reports whether a connection is bound to a session.
func (s *Store) ConnBound(ctx context.Context, connID, sid string) (bool, error) {
	return s.b.HasMember(ctx, sessKey(sid, ":conns"), connID)
}

// SessionNotes returns the small named values that the ingest service keeps about a session
// (SetSessionNotes): one record of the session, which lives and is deleted with it.
func (s *Store) SessionNotes(ctx context.Context, sid string) (map[string]string, error) {
	fields, err := s.b.Fields(ctx, sessKey(sid, ":notes"))
	if err != nil {
		return nil, err
	}
	notes := make(map[string]string, len(fields))
	for name, v := range fields {
		notes[name] = string(v)
	}
	return notes, nil
}

// NoteReplaced is the note of the sessions that a session replaced, which the visitor's cookie
// reaches through it. Of the notes it stays the longest (FinishDeletion).
const NoteReplaced = "replaced"

// SetSessionNotes sets named values of a session, leaving its other notes as they are.
func (s *Store) SetSessionNotes(ctx context.Context, sid string, notes map[string]string) error {
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return err
	}
	fields := make(map[string][]byte, len(notes))
	for name, v := range notes {
		fields[name] = []byte(v)
	}
	return s.b.SetFields(ctx, sessKey(sid, ":notes"), ttl, fields)
}

// SessionConns returns the connections bound to a session, oldest first.
func (s *Store) SessionConns(ctx context.Context, sid string) ([]ConnRecord, error) {
	ids, err := s.b.Members(ctx, sessKey(sid, ":conns"))
	if err != nil {
		return nil, err
	}
	out := make([]ConnRecord, 0, len(ids))
	for _, id := range ids {
		rec, ok, err := s.ConnRecord(ctx, id)
		if err != nil {
			return nil, err
		}
		if !ok { // a bound connection lives as long as the session: its loss is never silent
			return nil, fmt.Errorf("%w: connection %s of session %s", ErrEvidenceMissing, id, sid)
		}
		out = append(out, rec)
	}
	slices.SortFunc(out, func(a, b ConnRecord) int {
		return cmp.Or(a.AcceptedAt.Compare(b.AcceptedAt), cmp.Compare(a.ID, b.ID))
	})
	return out, nil
}

var (
	// ErrEvidenceMissing reports evidence listed for a session whose records are gone. Sealing
	// from that state would silently drop it.
	ErrEvidenceMissing = errors.New("store: evidence listed for the session is missing")
	// ErrNonceClosed reports an observation for a nonce that can no longer add evidence (unknown,
	// expired, used by a payload or closed by the server), or one that came too late for it
	// (ProbeWindow, LateObservationGrace).
	ErrNonceClosed = errors.New("store: the nonce is unknown, expired, used or closed")
	// ErrNonceFull reports an observation past the nonce's budget, or one larger than
	// MaxObservationBytes.
	ErrNonceFull = errors.New("store: the nonce holds its maximum of observations")
	// ErrSessionFull reports an observation past the session's budget, or a session observation
	// larger than MaxObservationBytes.
	ErrSessionFull = errors.New("store: the session holds its maximum of observations")
	// ErrObservationLate reports an observation that a probe received after its nonce's probe
	// window ended, while the nonce is still open for LateObservationGrace (ProbeNonce admits it
	// then). It wraps ErrNonceClosed: the nonce takes nothing more, and a probe gate counts the
	// refusal as a closed nonce, not as a store failure.
	ErrObservationLate = fmt.Errorf("%w: the observation came after the nonce's probe window", ErrNonceClosed)
	// ErrSeriesFull reports a series observation whose distinct value is not among the first
	// maxDistinct of its series (ObserveNonceSeries).
	ErrSeriesFull = errors.New("store: the series holds its maximum of distinct values")
	// ErrSessionClosed reports a session observation or a connection for an unknown session, or an
	// observation that came after the session's visit (Options.VisitTTL).
	ErrSessionClosed = errors.New("store: the session is unknown or its visit is over")
	// ErrConnFull reports a capture or observation past its connection's budget, or one larger
	// than MaxCaptureBytes or MaxObservationBytes.
	ErrConnFull = errors.New("store: the connection holds its maximum of captures or observations")
)

// Budgets for probe observations: the store's backstop behind the tighter budgets that the probe
// modules keep themselves. One observation is at most MaxObservationBytes, and its data nests at
// most MaxObservationDepth levels, so that the network records built from it stay within 56
// (docs/specs/evidence-bundle.md, "Limits on bundle files"). One page nonce takes
// MaxNonceObservations of them and MaxNonceObservationBytes in all, which covers a page that uses
// every module's own budget (W4: 596 records, about 1.2 MiB). One session takes
// MaxSessionObservations and MaxSessionObservationBytes over all its nonces and its own records,
// for its whole lifetime: the counters live and are deleted with the session, and an opt-in that
// keeps it for 30 days gives it no more room. Sizes are those of the record as the bundle writes
// it, one canonical JSON line with its kind, time and nonce. An observation that a budget refuses
// is counted by kind (DroppedObservations).
const (
	MaxObservationBytes        = 32 << 10
	MaxObservationDepth        = 32
	MaxNonceObservations       = 1024
	MaxNonceObservationBytes   = 2 << 20
	MaxSessionObservations     = 8192
	MaxSessionObservationBytes = 8 << 20
)

// Budgets for the evidence of one connection. The front server records a few captures and
// observations per connection (at most 16 SYNs among them), and these caps bound what a probe
// module can add as well: MaxConnCaptures captures whose records (kind, digest and meta, without
// the content) take MaxConnCaptureBytes, each with at most MaxCaptureBytes of content, and
// MaxConnObservations observations of MaxConnObservationBytes in all. A session binds a bounded
// number of connections (the ingest service's MaxSessionConns), so these also bound what its
// network files take from its connections.
const (
	MaxConnCaptures         = 32
	MaxConnCaptureBytes     = 64 << 10
	MaxCaptureBytes         = 1 << 20
	MaxConnObservations     = 32
	MaxConnObservationBytes = 64 << 10
)

// budget is one counter that an observation is charged to.
type budget struct {
	key    string
	n, max int64
}

// charge adds to every budget and returns the index of the first one that went past its maximum,
// or -1 when all fit. What a refused observation added is taken back, so it uses up nothing.
func (s *Store) charge(ctx context.Context, ttl time.Duration, budgets ...budget) (int, error) {
	for i, b := range budgets {
		v, err := s.b.IncrBy(ctx, b.key, b.n, ttl)
		if err == nil && v <= b.max {
			continue
		}
		charged := budgets[:i]
		if err == nil {
			charged = budgets[:i+1]
		}
		return i, errors.Join(err, s.refund(ctx, ttl, charged))
	}
	return -1, nil
}

// refund takes back what charge added for an observation that is not stored. It runs even when
// ctx is done, since the failure may be ctx's own deadline: the counters must not count what is
// not there, and a nonce's count says whether it holds evidence (observed).
func (s *Store) refund(ctx context.Context, ttl time.Duration, budgets []budget) error {
	ctx = context.WithoutCancel(ctx)
	var errs []error
	for _, b := range budgets {
		if _, err := s.b.IncrBy(ctx, b.key, -b.n, ttl); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func sessionBudgets(sid string, size int64) []budget {
	return []budget{
		{sessKey(sid, ":obscount"), 1, MaxSessionObservations},
		{sessKey(sid, ":obsbytes"), size, MaxSessionObservationBytes},
	}
}

// admits reports whether a nonce in state st takes an observation that a probe received at
// time at, and when that observation becomes sealable:
//   - an open nonce, while its probe window runs: the observation waits for the payload, or for
//     the server to close the nonce when the window and its grace are over;
//   - a nonce that a payload used, for an observation received before that moment and arriving
//     within the grace: a consumed nonce adds no evidence, but what a probe had already received
//     is evidence of the page, not of whoever read the nonce in the bundle later.
//
// A nonce the server closed takes nothing: it closes only after the grace.
func (s *Store) admits(st NonceInfo, at time.Time) (sealable time.Time, ok bool) {
	now := s.now()
	end := st.IssuedAt.Add(ProbeWindow)
	switch {
	case !st.Issued || !at.Before(end):
		return time.Time{}, false
	case st.Open():
		return end.Add(LateObservationGrace), now.Before(end.Add(LateObservationGrace))
	case st.UsedBy != "" && !st.ClosedAt.IsZero():
		late := st.ClosedAt.Add(LateObservationGrace)
		return late, at.Before(st.ClosedAt) && now.Before(late)
	}
	return time.Time{}, false
}

// ObserveNonce implements Recorder. It takes an observation while the nonce is open and its probe
// window runs, and one that a probe received before a payload used the nonce when it arrives
// within LateObservationGrace of that moment (admits). obs.At is the time the probe received it,
// on the server's clock; the zero value means now. Anything else answers ErrNonceClosed.
//
// The session is filed for a reseal at the moment the observation becomes sealable
// (SweepReseals), so it reaches the bundle even when no payload follows.
func (s *Store) ObserveNonce(ctx context.Context, nonce string, obs Observation) error {
	return s.observeNonce(ctx, nonce, obs, nil)
}

// Bounds of a nonce's series (ObserveNonceSeries).
const (
	// MaxSeriesDistinct bounds the distinct values that a series may take.
	MaxSeriesDistinct = 64
	// maxDistinctBytes bounds one distinct value.
	maxDistinctBytes = 256
)

// series names the series of an observation that ObserveNonceSeries records.
type series struct {
	name, distinct string
	max            int
}

// ObserveNonceSeries is ObserveNonce for an observation that belongs to a series of its nonce,
// such as the DNS queries and fetches of a resolver probe (W4's dnsauth), and implements
// SeriesRecorder. The store numbers a series' observations in the order it stores them, from 1
// and without gaps, whichever instance stores them and across restarts, and writes the number
// into the observation's data as its first member, "seq". data must be a non-empty JSON object
// without "seq".
//
// distinct, when not empty, names what the observation counts toward maxDistinct (dnsauth: the
// IPv4 /24 or IPv6 /48 of the resolver). A series takes observations of at most maxDistinct
// values, the first ones it took, and refuses the others with ErrSeriesFull, which it counts like
// a budget refusal. The check comes after the budgets: a value takes its place only for an
// observation that fits them, and keeps it. Numbers and values live and go with the nonce's
// observations.
func (s *Store) ObserveNonceSeries(ctx context.Context, nonce string, obs Observation, name, distinct string, maxDistinct int) error {
	switch {
	case !kindRE.MatchString(name):
		return fmt.Errorf("store: invalid series name %q", name)
	case maxDistinct < 1 || maxDistinct > MaxSeriesDistinct:
		return fmt.Errorf("store: a series takes 1 to %d distinct values, not %d", MaxSeriesDistinct, maxDistinct)
	case len(distinct) > maxDistinctBytes:
		return fmt.Errorf("store: a distinct value of %d bytes, more than %d", len(distinct), maxDistinctBytes)
	}
	return s.observeNonce(ctx, nonce, obs, &series{name: name, distinct: distinct, max: maxDistinct})
}

var _ SeriesRecorder = (*Store)(nil)

// seriesKey names a key of a nonce's series: its count ("seq") or a place for a distinct value.
func seriesKey(nonce, name, suffix string) string {
	return nonceKey(nonce, ":series:"+name+":"+suffix)
}

// seqBytes is what the number adds to a series observation's record, at most: "seq":1024, (a
// nonce takes MaxNonceObservations).
var seqBytes = int64(len(`"seq":` + strconv.Itoa(MaxNonceObservations) + ","))

// checkSeriesData reports whether data can take the number of its series.
func checkSeriesData(data json.RawMessage) error {
	var members map[string]json.RawMessage
	if err := json.Unmarshal(data, &members); err != nil || len(members) == 0 {
		return errors.New("store: a series observation needs a non-empty data object")
	}
	if _, ok := members["seq"]; ok {
		return errors.New("store: a series observation's data must not hold seq: the store writes it")
	}
	return nil
}

// claimDistinct reports whether distinct is among the first max values of a nonce's series, and
// takes a place for it when there is one. Places are numbered from 1 and written once (SetNX), so
// writers, on any instance, never hold more than max values between them, and a value holds one
// place: a writer looks at the places in order and stops at its own value or a free place.
func (s *Store) claimDistinct(ctx context.Context, nonce string, sr *series, ttl time.Duration) (bool, error) {
	if err := s.b.AddMembers(ctx, nonceKey(nonce, ":series"), ttl, sr.name); err != nil {
		return false, err
	}
	for i := 1; i <= sr.max; i++ {
		key := seriesKey(nonce, sr.name, strconv.Itoa(i))
		set, err := s.b.SetNX(ctx, key, []byte(sr.distinct), ttl)
		if err != nil || set {
			return set, err
		}
		v, ok, err := s.b.Get(ctx, key)
		if err != nil {
			return false, err
		}
		if ok && string(v) == sr.distinct {
			return true, nil
		}
	}
	return false, nil
}

// appendNumbered appends a series observation to its nonce's list, with its number written into
// its data, in one step with the count (Backend.IncrAppendAt).
func (s *Store) appendNumbered(ctx context.Context, nonce string, obs Observation, sr *series, ttl time.Duration) error {
	if err := s.b.AddMembers(ctx, nonceKey(nonce, ":series"), ttl, sr.name); err != nil {
		return err
	}
	// data is the record's last member: its opening brace is where an empty object's is.
	empty := obs
	empty.Data = json.RawMessage(`{}`)
	at := len(mustJSON(empty)) - 2
	_, err := s.b.IncrAppendAt(ctx, seriesKey(nonce, sr.name, "seq"), nonceKey(nonce, ":obs"), ttl, mustJSON(obs), at)
	return err
}

// seriesKeys returns the keys that a nonce's series, and the one named also, may have: their
// names, their counts and all their places. A deletion that runs beside an observation may have
// taken the names or any of the places already.
func (s *Store) seriesKeys(ctx context.Context, nonce string, also ...string) ([]string, error) {
	names, err := s.b.Members(ctx, nonceKey(nonce, ":series"))
	if err != nil {
		return nil, err
	}
	names = append(names, also...)
	slices.Sort(names)
	keys := []string{nonceKey(nonce, ":series")}
	for _, name := range slices.Compact(names) {
		keys = append(keys, seriesKey(nonce, name, "seq"))
		for i := 1; i <= MaxSeriesDistinct; i++ {
			keys = append(keys, seriesKey(nonce, name, strconv.Itoa(i)))
		}
	}
	return keys, nil
}

func (s *Store) observeNonce(ctx context.Context, nonce string, obs Observation, sr *series) error {
	obs, err := s.prepare(obs)
	if err != nil {
		return err
	}
	if sr != nil {
		if err := checkSeriesData(obs.Data); err != nil {
			return err
		}
	}
	st, ok, err := s.NonceState(ctx, nonce)
	if err != nil {
		return err
	}
	sealable, admitted := s.admits(st, obs.At)
	switch {
	case ok && !admitted && st.Open() && !obs.At.Before(st.IssuedAt.Add(ProbeWindow)):
		return ErrObservationLate // ProbeNonce still admits the nonce, for the grace
	case !ok || !admitted:
		return ErrNonceClosed
	}
	if visit, err := s.inVisit(ctx, st.SID, st.IssuedAt); err != nil {
		return err
	} else if !visit {
		return ErrNonceClosed // issued after the visit
	}
	obs.Nonce = nonce
	record := mustJSON(obs)
	size := int64(len(record))
	if sr != nil {
		size += seqBytes
	}
	ttl, err := s.sessionTTL(ctx, st.SID)
	if err != nil {
		return err
	}
	counted := obs.Kind
	if obs.Minor {
		counted = ""
	}
	drop := func(refusal error) error { return s.dropObservation(ctx, nonce, st.SID, counted, ttl, refusal) }
	if size > MaxObservationBytes {
		return drop(ErrNonceFull)
	}
	if s.admitObs != nil && !s.admitObs(ctx, st.SID, size) {
		return drop(ErrSessionFull)
	}
	budgets := append([]budget{
		{nonceKey(nonce, ":obscount"), 1, MaxNonceObservations},
		{nonceKey(nonce, ":obsbytes"), size, MaxNonceObservationBytes},
	}, sessionBudgets(st.SID, size)...)
	switch over, err := s.charge(ctx, ttl, budgets...); {
	case err != nil:
		return err
	case over == 0, over == 1:
		return drop(ErrNonceFull)
	case over > 1:
		return drop(ErrSessionFull)
	}
	// refused gives the budgets back for an observation that is not stored after all, and takes
	// back what its series wrote if the session was deleted meanwhile.
	refused := func(err error) error {
		err = errors.Join(err, s.refund(ctx, ttl, budgets))
		if _, known, nerr := s.NonceState(context.WithoutCancel(ctx), nonce); nerr == nil && !known {
			err = errors.Join(err, s.dropObserved(context.WithoutCancel(ctx), nonce, st.SID, sr))
		}
		return err
	}
	if sr != nil && sr.distinct != "" {
		if taken, err := s.claimDistinct(ctx, nonce, sr, ttl); err != nil {
			return refused(err)
		} else if !taken {
			return refused(drop(ErrSeriesFull))
		}
	}
	if err := s.ScheduleReseal(ctx, st.SID, sealable); err != nil {
		return refused(err)
	}
	if sr != nil {
		err = s.appendNumbered(ctx, nonce, obs, sr, ttl)
	} else {
		err = s.b.Append(ctx, nonceKey(nonce, ":obs"), ttl, record)
	}
	if err != nil {
		return refused(err)
	}
	// The check and the append are two steps: the session may have been deleted, or the nonce
	// closed, in between.
	after, known, err := s.NonceState(ctx, nonce)
	switch {
	case err != nil:
		return err
	case !known:
		// Deleted: nothing of a deleted session may stay. DeleteSession removes a nonce's records
		// in one step, so either it removed this observation or this does.
		return errors.Join(ErrNonceClosed, s.dropObserved(ctx, nonce, st.SID, sr))
	case st.Open() && !after.Open():
		// Closed meanwhile: the seal that followed may have read the list before this append.
		return s.ScheduleReseal(ctx, st.SID, s.now())
	}
	return nil
}

// dropObserved deletes what an observation of a deleted session left: the nonce's and the session's
// counts, the nonce's observations, and its series with the observation's own.
func (s *Store) dropObserved(ctx context.Context, nonce, sid string, sr *series) error {
	var own []string
	if sr != nil {
		own = []string{sr.name}
	}
	keys, err := s.seriesKeys(ctx, nonce, own...)
	if err != nil {
		return err
	}
	return s.b.Del(ctx, append(keys, nonceKey(nonce, ":obs"), nonceKey(nonce, ":obscount"), nonceKey(nonce, ":obsbytes"),
		sessKey(sid, ":obscount"), sessKey(sid, ":obsbytes"))...)
}

// ObserveSession implements Recorder. With a VisitTTL it takes observations for a known session
// until the last nonce of the visit can no longer probe, and answers ErrSessionClosed after.
func (s *Store) ObserveSession(ctx context.Context, sid string, obs Observation) error {
	obs, err := s.prepare(obs)
	if err != nil {
		return err
	}
	if visit, err := s.inVisit(ctx, sid, obs.At.Add(-ProbeWindow-LateObservationGrace)); err != nil {
		return err
	} else if !visit {
		return ErrSessionClosed
	}
	record := mustJSON(obs)
	size := int64(len(record))
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return err
	}
	if size > MaxObservationBytes {
		return s.dropObservation(ctx, "", sid, obs.Kind, ttl, ErrSessionFull)
	}
	if s.admitObs != nil && !s.admitObs(ctx, sid, size) {
		return s.dropObservation(ctx, "", sid, obs.Kind, ttl, ErrSessionFull)
	}
	if over, err := s.charge(ctx, ttl, sessionBudgets(sid, size)...); err != nil {
		return err
	} else if over >= 0 {
		return s.dropObservation(ctx, "", sid, obs.Kind, ttl, ErrSessionFull)
	}
	if err := s.b.Append(ctx, sessKey(sid, ":obs"), ttl, record); err != nil {
		return errors.Join(err, s.refund(ctx, ttl, sessionBudgets(sid, size)))
	}
	return nil
}

// inVisit reports whether time t falls within the visit of a session: before VisitTTL after its
// start. Without a VisitTTL every time does; with one, an unknown session has no visit.
func (s *Store) inVisit(ctx context.Context, sid string, t time.Time) (bool, error) {
	if s.opt.VisitTTL <= 0 {
		return true, nil
	}
	sess, ok, err := s.Session(ctx, sid)
	if err != nil || !ok {
		return false, err
	}
	return t.Before(sess.CreatedAt.Add(s.opt.VisitTTL)), nil
}

// dropObservation counts an observation of a session, and of a nonce when it names one, that a
// budget refused, by kind ("" to count none), for as long as the session lives, and returns refusal.
// The first refusal of a kind files the session for a reseal: the bundle then says that the kind
// is incomplete even when no other evidence follows. Later ones change no conclusion and wait
// for the next reseal.
func (s *Store) dropObservation(ctx context.Context, nonce, sid, kind string, ttl time.Duration, refusal error) error {
	var err error
	if kind != "" {
		var n int64
		if n, err = s.b.Incr(ctx, sessKey(sid, ":dropped:"+kind), ttl); err == nil {
			err = s.b.AddMembers(ctx, sessKey(sid, ":dropped-kinds"), ttl, kind)
		}
		if err == nil && n == 1 {
			err = s.ScheduleReseal(ctx, sid, s.now())
		}
	}
	// The session may have been deleted meanwhile, and nothing of one may stay. A deletion reads
	// the kinds once it has marked the session: either it finds this one, or this finds the mark,
	// or no session any more.
	ctx = context.WithoutCancel(ctx)
	if _, live, serr := s.Session(ctx, sid); serr != nil {
		err = errors.Join(err, serr)
	} else if !live {
		left := []string{sessKey(sid, ":dropped:"+kind), sessKey(sid, ":obscount"), sessKey(sid, ":obsbytes")}
		if nonce != "" { // what charging it left
			left = append(left, nonceKey(nonce, ":obscount"), nonceKey(nonce, ":obsbytes"))
		}
		// Of the kinds only this one goes: the deletion may still have to read the others.
		err = errors.Join(err, s.b.Del(ctx, left...), s.b.RemoveMembers(ctx, sessKey(sid, ":dropped-kinds"), kind))
	}
	if err != nil {
		return errors.Join(refusal, err)
	}
	return refusal
}

// ObservedSize returns how many probe observations a session holds, and their bytes.
func (s *Store) ObservedSize(ctx context.Context, sid string) (count, bytes int64, err error) {
	for suffix, n := range map[string]*int64{":obscount": &count, ":obsbytes": &bytes} {
		v, ok, err := s.b.Get(ctx, sessKey(sid, suffix))
		if err != nil {
			return 0, 0, err
		}
		if ok {
			if *n, err = strconv.ParseInt(string(v), 10, 64); err != nil {
				return 0, 0, err
			}
		}
	}
	return count, bytes, nil
}

// DroppedObservations returns, by kind, how many probe observations the budgets refused for a
// session (MaxSessionObservationBytes and the others). Its network/<kind>.jsonl files, and the
// records built from them, lack those.
func (s *Store) DroppedObservations(ctx context.Context, sid string) (map[string]int64, error) {
	return s.droppedByKind(ctx, func(suffix string) string { return sessKey(sid, suffix) })
}

// droppedByKind returns the refused observations of a session or a connection, whose keys key
// names.
func (s *Store) droppedByKind(ctx context.Context, key func(suffix string) string) (map[string]int64, error) {
	kinds, err := s.b.Members(ctx, key(":dropped-kinds"))
	if err != nil {
		return nil, err
	}
	out := map[string]int64{}
	for _, kind := range kinds {
		v, ok, err := s.b.Get(ctx, key(":dropped:"+kind))
		if err != nil {
			return nil, err
		}
		if n, _ := strconv.ParseInt(string(v), 10, 64); ok && n > 0 {
			out[kind] = n
		}
	}
	return out, nil
}

// SessionNonces returns the nonces issued to or used by a session, sorted.
func (s *Store) SessionNonces(ctx context.Context, sid string) ([]string, error) {
	nonces, err := s.b.Members(ctx, sessKey(sid, ":nonces"))
	slices.Sort(nonces)
	return nonces, err
}

// SessionObservations returns the probe observations of a session: those recorded for the session
// and those recorded for any nonce issued to or used by it, oldest first.
func (s *Store) SessionObservations(ctx context.Context, sid string) ([]Observation, error) {
	out, err := listJSON[Observation](ctx, s.b, sessKey(sid, ":obs"))
	if err != nil {
		return nil, err
	}
	nonces, err := s.b.Members(ctx, sessKey(sid, ":nonces"))
	if err != nil {
		return nil, err
	}
	slices.Sort(nonces)
	for _, n := range nonces {
		obs, err := listJSON[Observation](ctx, s.b, nonceKey(n, ":obs"))
		if err != nil {
			return nil, err
		}
		out = append(out, obs...)
	}
	slices.SortStableFunc(out, func(a, b Observation) int { return a.At.Compare(b.At) })
	return out, nil
}

// SealableObservations returns the probe observations a bundle may hold, oldest first: those
// recorded for the session, and those of its nonces that can no longer add evidence (used by a
// payload, closed by the server, or expired unused). The observations of an open nonce wait, so a
// bundle never names a nonce that could still claim a payload. held lists those open nonces.
//
// They do not wait for ever: an open nonce whose probe window and grace are over is closed here
// (closeProbed), before its observations are read. A page that fired its probes and never sent
// its payload therefore has them sealed by the reseal that ObserveNonce scheduled.
func (s *Store) SealableObservations(ctx context.Context, sid string) (obs []Observation, held []string, err error) {
	out, err := listJSON[Observation](ctx, s.b, sessKey(sid, ":obs"))
	if err != nil {
		return nil, nil, err
	}
	nonces, err := s.b.Members(ctx, sessKey(sid, ":nonces"))
	if err != nil {
		return nil, nil, err
	}
	slices.Sort(nonces)
	for _, n := range nonces {
		if has, err := s.observed(ctx, n); err != nil {
			return nil, nil, err
		} else if !has {
			continue // a nonce without observations stays as it is
		}
		st, _, err := s.NonceState(ctx, n)
		if err != nil {
			return nil, nil, err
		}
		if st, err = s.closeProbed(ctx, n, st); err != nil {
			return nil, nil, err
		}
		if st.Open() {
			held = append(held, n)
			continue
		}
		// Read after the nonce closed: every observation admitted before that is in the list.
		list, err := listJSON[Observation](ctx, s.b, nonceKey(n, ":obs"))
		if err != nil {
			return nil, nil, err
		}
		out = append(out, list...)
	}
	slices.SortStableFunc(out, func(a, b Observation) int { return a.At.Compare(b.At) })
	return out, held, nil
}

// keepSession extends the keys of a session, of its bound connections and of its nonces to ttl
// once its retention grew past SessionTTL, so that evidence written earlier lives as long as the
// retention promises.
func (s *Store) keepSession(ctx context.Context, sid string, ttl time.Duration) error {
	if ttl <= s.evidenceTTL() {
		return nil // every key was written with at least evidenceTTL
	}
	for _, suffix := range []string{"", ":segments", ":binding", ":conns", ":nonces", ":notes", ":obs", ":obscount", ":obsbytes", ":dropped-kinds", ":collected", ":collected-signals", ":blobs-received", ":blobs-rejected"} {
		if err := s.b.Expire(ctx, sessKey(sid, suffix), ttl); err != nil {
			return err
		}
	}
	dropped, err := s.b.Members(ctx, sessKey(sid, ":dropped-kinds"))
	if err != nil {
		return err
	}
	for _, kind := range dropped {
		if err := s.b.Expire(ctx, sessKey(sid, ":dropped:"+kind), ttl); err != nil {
			return err
		}
	}
	segs, err := s.Segments(ctx, sid)
	if err != nil {
		return err
	}
	for _, seg := range segs {
		if err := s.b.Expire(ctx, sessKey(sid, ":payload:"+part(seg.PayloadID)), ttl); err != nil {
			return err
		}
	}
	conns, err := s.b.Members(ctx, sessKey(sid, ":conns"))
	if err != nil {
		return err
	}
	for _, id := range conns {
		if err := s.keepConn(ctx, id, s.now().Add(ttl), ""); err != nil {
			return err
		}
	}
	nonces, err := s.b.Members(ctx, sessKey(sid, ":nonces"))
	if err != nil {
		return err
	}
	for _, n := range nonces {
		keys, err := s.seriesKeys(ctx, n)
		if err != nil {
			return err
		}
		for _, suffix := range []string{":obs", ":obscount", ":obsbytes", ":use", ":late"} {
			keys = append(keys, nonceKey(n, suffix))
		}
		for _, key := range keys {
			if err := s.b.Expire(ctx, key, ttl); err != nil {
				return err
			}
		}
	}
	return nil
}

// Collected returns what a session has collected; ok is false before its first payload.
func (s *Store) Collected(ctx context.Context, sid string) (CollectionState, bool, error) {
	digest, ok, err := s.b.Get(ctx, sessKey(sid, ":collected"))
	if err != nil || !ok {
		return CollectionState{}, false, err
	}
	fields, err := s.b.Fields(ctx, sessKey(sid, ":collected-signals"))
	if err != nil {
		return CollectionState{}, false, err
	}
	st := CollectionState{EnvDigest: string(digest), Signals: make(map[string]SignalState, len(fields))}
	for id, raw := range fields {
		var sig SignalState
		if err := json.Unmarshal(raw, &sig); err != nil {
			return CollectionState{}, false, fmt.Errorf("store: decode signal state %s: %w", id, err)
		}
		st.Signals[id] = sig
	}
	return st, true, nil
}

// UpdateCollected records the environment digest of a session's latest payload and merges the
// given signal states into what the session has collected.
func (s *Store) UpdateCollected(ctx context.Context, sid, envDigest string, signals map[string]SignalState) error {
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return err
	}
	if len(signals) > 0 {
		fields := make(map[string][]byte, len(signals))
		for id, sig := range signals {
			fields[id] = mustJSON(sig)
		}
		if err := s.b.SetFields(ctx, sessKey(sid, ":collected-signals"), ttl, fields); err != nil {
			return err
		}
	}
	return s.b.Set(ctx, sessKey(sid, ":collected"), []byte(envDigest), ttl)
}

// SetBundle points a session at its latest bundle manifest (a digest in Blobs).
func (s *Store) SetBundle(ctx context.Context, sid, manifestDigest string) error {
	if err := s.b.Set(ctx, sessKey(sid, ":bundle"), []byte(manifestDigest), s.opt.RetainTTL); err != nil {
		return err
	}
	return s.b.AddMembers(ctx, liveBundlesKey, 0, sid)
}

// BundleOf returns the digest of a session's latest bundle manifest.
func (s *Store) BundleOf(ctx context.Context, sid string) (string, bool, error) {
	v, ok, err := s.b.Get(ctx, sessKey(sid, ":bundle"))
	return string(v), ok, err
}

// Allow counts one event for (name, key) in the current fixed window and reports whether the
// count is within limit. A limit of zero or less disables the check.
func (s *Store) Allow(ctx context.Context, name, key string, limit int, window time.Duration) (bool, error) {
	if limit <= 0 || window <= 0 {
		return true, nil
	}
	slot := s.opt.Now().UnixNano() / int64(window)
	n, err := s.b.Incr(ctx, "rl:"+part(name)+":"+part(key)+":"+strconv.FormatInt(slot, 10), 2*window)
	if err != nil {
		return false, err
	}
	return n <= int64(limit), nil
}

// Used returns what AllowN counted for name and key in the current window.
func (s *Store) Used(ctx context.Context, name, key string, window time.Duration) (int64, error) {
	if window <= 0 {
		return 0, nil
	}
	slot := s.opt.Now().UnixNano() / int64(window)
	v, ok, err := s.b.Get(ctx, "rb:"+part(name)+":"+part(key)+":"+strconv.FormatInt(slot, 10))
	if err != nil || !ok {
		return 0, err
	}
	return strconv.ParseInt(string(v), 10, 64)
}

// GiveBack takes n units that Reserve charged back.
func (s *Store) GiveBack(ctx context.Context, name, key string, n int64, window time.Duration) error {
	_, err := s.AllowN(ctx, name, key, -n, 1, window)
	return err
}

// Reserve is AllowN, but a refused request is charged nothing.
func (s *Store) Reserve(ctx context.Context, name, key string, n, limit int64, window time.Duration) (bool, error) {
	ok, err := s.AllowN(ctx, name, key, n, limit, window)
	if err != nil || ok {
		return ok, err
	}
	_, err = s.AllowN(context.WithoutCancel(ctx), name, key, -n, limit, window)
	return false, err
}

// AllowN is Allow for a budget of units, such as bytes, within a window: it charges n units and
// reports whether the window's total stays within limit. A refused request is charged too.
func (s *Store) AllowN(ctx context.Context, name, key string, n, limit int64, window time.Duration) (bool, error) {
	if limit <= 0 || window <= 0 {
		return true, nil
	}
	slot := s.opt.Now().UnixNano() / int64(window)
	total, err := s.b.IncrBy(ctx, "rb:"+part(name)+":"+part(key)+":"+strconv.FormatInt(slot, 10), n, 2*window)
	if err != nil {
		return false, err
	}
	return total <= limit, nil
}
