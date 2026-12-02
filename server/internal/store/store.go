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
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

// Options sets the lifetimes of the correlation state. Zero values select the defaults.
type Options struct {
	// SessionTTL keeps sessions, their segments, bound connections and probe observations
	// (default 7 days). It also bounds how long a retried payload is still recognised.
	SessionTTL time.Duration
	// ConnTTL keeps connections that were never bound to a session (default 10 minutes, plan §6.1).
	ConnTTL time.Duration
	// NonceTTL keeps issued page nonces (default 24 hours).
	NonceTTL time.Duration
	// StateTTL keeps plans and per-browser collection state (default 45 days, longer than the
	// 30-day refresh interval of S signals).
	StateTTL time.Duration
	// RetainTTL keeps the pointer from a session to its latest bundle manifest (default 30 days,
	// the raw-data retention of plan §11).
	RetainTTL time.Duration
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
	if o.NonceTTL <= 0 {
		o.NonceTTL = 24 * time.Hour
	}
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
	b      Backend
	blobs  Blobs
	opt    Options
	feedMu sync.Mutex // orders feed appends and reads in this process
}

var _ Recorder = (*Store)(nil)

// New returns a Store.
func New(b Backend, blobs Blobs, opt Options) *Store {
	return &Store{b: b, blobs: blobs, opt: opt.withDefaults()}
}

// Blobs returns the content-addressed store.
func (s *Store) Blobs() Blobs { return s.blobs }

// Options returns the effective lifetimes.
func (s *Store) Options() Options { return s.opt }

func (s *Store) now() time.Time { return s.opt.Now().UTC() }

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

func sessKey(sid, suffix string) string { return "sess:" + part(sid) + suffix }
func connKey(id, suffix string) string  { return "conn:" + part(id) + suffix }
func nonceKey(n, suffix string) string  { return "nonce:" + part(n) + suffix }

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

func mustJSON(v any) []byte {
	data, err := json.Marshal(v)
	if err != nil {
		panic(fmt.Sprintf("store: encode %T: %v", v, err))
	}
	return data
}

// StartSession creates the session record when sid is new and refreshes its lifetime otherwise.
// It reports whether the session was created.
func (s *Store) StartSession(ctx context.Context, sid string) (Session, bool, error) {
	return s.StartSessionAt(ctx, sid, s.now())
}

// StartSessionAt is StartSession with the creation time of a new session given (ingest replay
// mode takes it from the replayed segment).
func (s *Store) StartSessionAt(ctx context.Context, sid string, createdAt time.Time) (Session, bool, error) {
	sess := Session{SID: sid, CreatedAt: createdAt.UTC()}
	key := sessKey(sid, "")
	created, err := s.b.SetNX(ctx, key, mustJSON(sess), s.opt.SessionTTL)
	if err != nil || created {
		return sess, created, err
	}
	existing, ok, err := getJSON[Session](ctx, s.b, key)
	if err != nil {
		return Session{}, false, err
	}
	if !ok { // expired between the two calls
		return s.StartSessionAt(ctx, sid, createdAt)
	}
	return existing, false, s.b.Expire(ctx, key, s.opt.SessionTTL)
}

// Session returns a session record.
func (s *Store) Session(ctx context.Context, sid string) (Session, bool, error) {
	return getJSON[Session](ctx, s.b, sessKey(sid, ""))
}

type nonceRecord struct {
	SID      string    `json:"sid"`
	IssuedAt time.Time `json:"issuedAt"`
}

// IssueNonce issues a page nonce for a session.
func (s *Store) IssueNonce(ctx context.Context, sid string) (string, error) {
	n := NewID("n")
	if err := s.b.Set(ctx, nonceKey(n, ""), mustJSON(nonceRecord{SID: sid, IssuedAt: s.now()}), s.opt.NonceTTL); err != nil {
		return "", err
	}
	return n, s.b.AddMembers(ctx, sessKey(sid, ":nonces"), s.opt.SessionTTL, n)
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

// NonceSession resolves a nonce to the session it was issued to or first used by.
func (s *Store) NonceSession(ctx context.Context, nonce string) (string, bool, error) {
	rec, ok, err := getJSON[nonceRecord](ctx, s.b, nonceKey(nonce, ""))
	if err != nil || ok {
		return rec.SID, ok, err
	}
	use, ok, err := s.b.Get(ctx, nonceKey(nonce, ":use"))
	if err != nil || !ok {
		return "", false, err
	}
	sid, _, _ := bytes.Cut(use, []byte("\n"))
	return string(sid), true, nil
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
)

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
	}
	return "claim(" + strconv.Itoa(int(c)) + ")"
}

// ClaimPayload implements idempotent ingest (dedup layer 3): each (sid, payloadId) is accepted
// once, and a nonce may be reused only by retries of the same payload. Every step is a single
// atomic backend operation, so concurrent duplicates (fetch and sendBeacon) are safe.
func (s *Store) ClaimPayload(ctx context.Context, sid, payloadID, nonce string, requireIssued bool) (Claim, error) {
	pkey := sessKey(sid, ":payload:"+part(payloadID))
	if _, ok, err := s.b.Get(ctx, pkey); err != nil || ok {
		return Duplicate, err
	}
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
	}
	use := []byte(sid + "\n" + payloadID)
	ukey := nonceKey(nonce, ":use")
	for attempt := 0; ; attempt++ {
		set, err := s.b.SetNX(ctx, ukey, use, s.opt.SessionTTL)
		if err != nil {
			return 0, err
		}
		if set {
			break
		}
		existing, ok, err := s.b.Get(ctx, ukey)
		if err != nil {
			return 0, err
		}
		if ok {
			if !bytes.Equal(existing, use) {
				return NonceReused, nil
			}
			break // a retry of the same payload
		}
		if attempt > 0 {
			return 0, errors.New("store: nonce binding keeps expiring")
		}
	}
	created, err := s.b.SetNX(ctx, pkey, []byte("pending"), s.opt.SessionTTL)
	if err != nil {
		return 0, err
	}
	if !created {
		return Duplicate, nil
	}
	return Claimed, s.b.AddMembers(ctx, sessKey(sid, ":nonces"), s.opt.SessionTTL, nonce)
}

// ReleasePayload forgets a claim whose payload could not be stored, so that a retry succeeds.
func (s *Store) ReleasePayload(ctx context.Context, sid, payloadID string) error {
	return s.b.Del(ctx, sessKey(sid, ":payload:"+part(payloadID)))
}

// CommitSegment records an accepted payload as the session's next bundle segment.
func (s *Store) CommitSegment(ctx context.Context, sid string, seg Segment) error {
	if err := s.b.Append(ctx, sessKey(sid, ":segments"), s.opt.SessionTTL, mustJSON(seg)); err != nil {
		return err
	}
	return s.b.Set(ctx, sessKey(sid, ":payload:"+part(seg.PayloadID)), []byte("stored"), s.opt.SessionTTL)
}

// Segments returns the session's accepted payloads in arrival order.
func (s *Store) Segments(ctx context.Context, sid string) ([]Segment, error) {
	return listJSON[Segment](ctx, s.b, sessKey(sid, ":segments"))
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

// connTTL is the session lifetime for connections bound to a session and ConnTTL otherwise.
func (s *Store) connTTL(ctx context.Context, connID string) (time.Duration, error) {
	_, bound, err := s.b.Get(ctx, connKey(connID, ":bound"))
	if err != nil {
		return 0, err
	}
	if bound {
		return s.opt.SessionTTL, nil
	}
	return s.opt.ConnTTL, nil
}

// AddCapture implements Recorder.
func (s *Store) AddCapture(ctx context.Context, connID, kind, mediaType string, content []byte, meta any) (Capture, error) {
	if !kindRE.MatchString(kind) {
		return Capture{}, fmt.Errorf("store: invalid capture kind %q", kind)
	}
	digest, err := s.blobs.Put(ctx, content)
	if err != nil {
		return Capture{}, err
	}
	c := Capture{Kind: kind, SHA256: digest, MediaType: mediaType, Bytes: int64(len(content)), At: s.now()}
	if meta != nil {
		if c.Meta, err = json.Marshal(meta); err != nil {
			return Capture{}, fmt.Errorf("store: encode capture meta: %w", err)
		}
	}
	ttl, err := s.connTTL(ctx, connID)
	if err != nil {
		return Capture{}, err
	}
	return c, s.b.Append(ctx, connKey(connID, ":captures"), ttl, mustJSON(c))
}

var kindRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)

// prepare validates an observation and normalises it to one compact JSON line.
func (s *Store) prepare(obs Observation) (Observation, error) {
	if !kindRE.MatchString(obs.Kind) || obs.Kind == "connections" { // network/connections.jsonl is the index
		return obs, fmt.Errorf("store: invalid observation kind %q", obs.Kind)
	}
	trimmed := bytes.TrimLeft(obs.Data, " \t\r\n")
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return obs, errors.New("store: observation data must be a JSON object")
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, obs.Data); err != nil {
		return obs, fmt.Errorf("store: observation data: %w", err)
	}
	if err := canonjson.Check(obs.Data); err != nil { // the bundle writes it in canonical JSON
		return obs, fmt.Errorf("store: observation data: %w", err)
	}
	obs.Data = compact.Bytes()
	if obs.At.IsZero() {
		obs.At = s.now()
	}
	obs.At = obs.At.UTC()
	return obs, nil
}

// ObserveConn implements Recorder.
func (s *Store) ObserveConn(ctx context.Context, connID string, obs Observation) error {
	obs, err := s.prepare(obs)
	if err != nil {
		return err
	}
	obs.ConnID = connID
	ttl, err := s.connTTL(ctx, connID)
	if err != nil {
		return err
	}
	return s.b.Append(ctx, connKey(connID, ":obs"), ttl, mustJSON(obs))
}

// BindConn implements Recorder. It is idempotent; the front server calls it once per connection
// and session.
func (s *Store) BindConn(ctx context.Context, connID, sid string) error {
	ttl := s.opt.SessionTTL
	if err := s.b.AddMembers(ctx, sessKey(sid, ":conns"), ttl, connID); err != nil {
		return err
	}
	if err := s.b.AddMembers(ctx, connKey(connID, ":sids"), ttl, sid); err != nil {
		return err
	}
	if err := s.b.Set(ctx, connKey(connID, ":bound"), []byte("1"), ttl); err != nil {
		return err
	}
	for _, suffix := range []string{"", ":captures", ":obs"} {
		if err := s.b.Expire(ctx, connKey(connID, suffix), ttl); err != nil {
			return err
		}
	}
	return nil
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
	return rec, true, nil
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
		if ok {
			out = append(out, rec)
		}
	}
	slices.SortFunc(out, func(a, b ConnRecord) int {
		return cmp.Or(a.AcceptedAt.Compare(b.AcceptedAt), cmp.Compare(a.ID, b.ID))
	})
	return out, nil
}

// ObserveNonce implements Recorder.
func (s *Store) ObserveNonce(ctx context.Context, nonce string, obs Observation) error {
	obs, err := s.prepare(obs)
	if err != nil {
		return err
	}
	obs.Nonce = nonce
	return s.b.Append(ctx, nonceKey(nonce, ":obs"), s.opt.SessionTTL, mustJSON(obs))
}

// ObserveSession implements Recorder.
func (s *Store) ObserveSession(ctx context.Context, sid string, obs Observation) error {
	obs, err := s.prepare(obs)
	if err != nil {
		return err
	}
	return s.b.Append(ctx, sessKey(sid, ":obs"), s.opt.SessionTTL, mustJSON(obs))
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

// SavePlan stores an issued plan.
func (s *Store) SavePlan(ctx context.Context, p PlanRecord) error {
	if err := s.b.Set(ctx, "plan:"+part(p.PlanID), mustJSON(p), s.opt.StateTTL); err != nil {
		return err
	}
	if p.SID == "" {
		return nil
	}
	return s.b.AddMembers(ctx, sessKey(p.SID, ":plans"), s.opt.StateTTL, p.PlanID)
}

// Plan returns an issued plan.
func (s *Store) Plan(ctx context.Context, planID string) (PlanRecord, bool, error) {
	return getJSON[PlanRecord](ctx, s.b, "plan:"+part(planID))
}

// SessionBrowser returns the browser key a session is linked to.
func (s *Store) SessionBrowser(ctx context.Context, sid string) (string, bool, error) {
	v, ok, err := s.b.Get(ctx, sessKey(sid, ":browser"))
	return string(v), ok, err
}

// BindBrowser links a session to a browser key.
func (s *Store) BindBrowser(ctx context.Context, sid, key string) error {
	return s.b.Set(ctx, sessKey(sid, ":browser"), []byte(key), s.opt.SessionTTL)
}

// Browser returns the collection state of a browser.
func (s *Store) Browser(ctx context.Context, key string) (BrowserState, bool, error) {
	st, ok, err := getJSON[BrowserState](ctx, s.b, "browser:"+part(key))
	if err != nil || !ok {
		return st, ok, err
	}
	fields, err := s.b.Fields(ctx, "browser:"+part(key)+":signals")
	if err != nil {
		return st, false, err
	}
	st.Signals = make(map[string]SignalState, len(fields))
	for id, raw := range fields {
		var sig SignalState
		if err := json.Unmarshal(raw, &sig); err != nil {
			return st, false, fmt.Errorf("store: decode signal state %s: %w", id, err)
		}
		st.Signals[id] = sig
	}
	return st, true, nil
}

// UpdateBrowser records a browser's environment digest and consent level and merges the given
// signal states into its collection state.
func (s *Store) UpdateBrowser(ctx context.Context, key, envDigest, consentLevel string, signals map[string]SignalState) error {
	st := BrowserState{Key: key, EnvDigest: envDigest, ConsentLevel: consentLevel, UpdatedAt: s.now()}
	if err := s.b.Set(ctx, "browser:"+part(key), mustJSON(st), s.opt.StateTTL); err != nil {
		return err
	}
	fields := make(map[string][]byte, len(signals))
	for id, sig := range signals {
		fields[id] = mustJSON(sig)
	}
	if len(fields) == 0 {
		return s.b.Expire(ctx, "browser:"+part(key)+":signals", s.opt.StateTTL)
	}
	return s.b.SetFields(ctx, "browser:"+part(key)+":signals", s.opt.StateTTL, fields)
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
