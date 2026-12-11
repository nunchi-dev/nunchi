package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// SessionResponse is the body of POST /session.
type SessionResponse struct {
	SID             string `json:"sid"`
	Nonce           string `json:"nonce"`
	NonceExpiresAt  string `json:"nonceExpiresAt"`
	RegistryVersion string `json:"registryVersion"`
	// Replaced lists the full sessions that this session replaced and that are still kept,
	// oldest first; empty when there are none. Every answer for the session carries it, so a
	// page that resumes the session learns where its kept payloads may move from.
	Replaced []string `json:"replaced"`
}

// Notes that the ingest service keeps with a session (store.SessionNotes). They are one record
// of the session and are deleted with it.
const (
	// noteFull marks a full session: fullRefused once it refused a payload for lack of room (413
	// session-full), fullReplaced once another session replaced it.
	noteFull = "full"
	// noteVisitors holds the visitor ids recorded for the session: a JSON array of visitorNote,
	// oldest first.
	noteVisitors = "visitors"
	// notePrefix is the client network (clientPrefix) of the request that started the session.
	// Its storage budget pays for what the session's reseals write (chargeReseal).
	notePrefix = "prefix"
	// noteReplaced holds the full sessions that the session replaced (POST /session on a full
	// session), with those that they replaced: a JSON array of sids, oldest first, at most
	// maxReplaced. Deleting or opting out of the session reaches them (visitorSessions).
	noteReplaced = store.NoteReplaced
	// noteReplayed is when a replayed session's first segment was replayed, on the server's
	// clock: its retention counts from then (retainedFrom).
	noteReplayed = "replayed"
	// noteRoomUsed holds what the session's payloads take of its room (sessionRoom, JSON), for
	// POST /plan, which reads no segment: a client decides how large their records are.
	noteRoomUsed = "room"
	// noteKept holds the bytes of a session's records in the store that counted in
	// Rates.KeptPerPrefix when its visitor last opted in or out (kept.go), so that none counts
	// twice.
	noteKept = "kept"
)

// sessionRoom is the value of noteRoomUsed.
type sessionRoom struct {
	Payloads int   `json:"payloads"`
	Bytes    int64 `json:"bytes"`
	Full     bool  `json:"full"` // one of them is a full payload
}

// noteRoom notes what the payloads of a session take of its room. The caller holds the session
// lock.
func (s *Service) noteRoom(ctx context.Context, sid string) error {
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return err
	}
	room := sessionRoom{Payloads: len(segs)}
	for _, seg := range segs {
		room.Bytes += seg.Bytes
		room.Full = room.Full || seg.Mode == "full"
	}
	data, err := json.Marshal(room)
	if err != nil {
		return err
	}
	return s.st.SetSessionNotes(ctx, sid, map[string]string{noteRoomUsed: string(data)})
}

// Values of noteFull.
const (
	fullRefused  = "1"
	fullReplaced = "replaced"
)

// maxReplaced bounds the replaced sessions a session lists. A full session is kept for its own
// retention, an hour for a visit, so older ones are gone already.
const maxReplaced = 64

// maxVisitorIDs bounds the visitor ids recorded for one session. A browser holds one, and gets
// another only after an opt-out and a new opt-in; a client that sends a new visitor cookie with
// every request must not grow the session without bound.
const maxVisitorIDs = 16

// visitorNote is one visitor id that the browser of a session held, and when the server recorded
// it: the id the session's requests began to carry, or the one an opt-in issued.
type visitorNote struct {
	At time.Time `json:"at"`
	ID string    `json:"id"`
}

// handleSession issues (or resumes) the session and a fresh page nonce (plan §6.2). The body
// returns the public session id, which payloads carry; the HttpOnly cookie holds a separate secret
// token, which the store keeps only as its SHA-256 and which never appears in a body, a log or a
// bundle.
//
// A session that is full is not resumed: the request enters the one that replaced it, or starts
// that one, with a new id and a new token (docs/specs/server-api.md, "Session limits"). That is
// how a page goes on after 413 session-full, and how a visitor who comes back after a visit's
// hour starts a new visit.
func (s *Service) handleSession(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	// The answer sets the session cookie, so a page of another site must not call it: it would
	// replace the visitor's session, which nothing then reaches for an early deletion.
	if r.Header.Get("Origin") != "" && !s.originAllowed(r) && !ownOrigin(r) {
		s.respondErr(w, r, fail(http.StatusForbidden, "origin-not-allowed", "a page of this origin may not start a session"))
		return
	}
	if !s.allow(ctx, "session-prefix", clientPrefix(r), s.cfg.Rates.SessionPerPrefix) {
		s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "too many sessions from this network"))
		return
	}
	sid, token, err := s.sessionFromCookie(r)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	left := "" // a session that is gone: through the next one the cookie reaches what may be left
	if sid != "" {
		if _, ok, err := s.st.Session(ctx, sid); err != nil {
			s.respondErr(w, r, err)
			return
		} else if !ok { // expired, or its deletion failed half-way
			if err := s.finishDeletion(context.WithoutCancel(ctx), sid); err != nil {
				s.log.Error("end a deletion; its visitor goes on in another session", "sid", sid, "err", err)
			}
			left, sid = sid, ""
		} else if !s.allow(ctx, "session-resume", sid, s.cfg.Rates.SessionPerSession) {
			s.respondErr(w, r, fail(http.StatusTooManyRequests, "rate-limited", "this session was resumed too often"))
			return
		}
	}
	ctx, turn, err := s.turn(ctx, false) // a session that is resumed is read, and may be resealed
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	defer turn.leave()
	// A client that goes away does not stop this halfway, with a session that lists a connection
	// whose evidence it then loses (store.BindConn).
	ctx = context.WithoutCancel(ctx)
	_, vid, _ := requestVisitor(r)
	owner := sid // the session that the cookie's token names
	var nonce string
	// The cookie's session, or the one that replaced it when it is full, or else a new one, which
	// is always entered. Each hop follows one replacement, so there are few of them.
	for hop := 0; ; hop++ {
		resume := sid != ""
		if !resume {
			sid = store.NewID("s")
		}
		var entered, full bool
		if nonce, entered, full, err = s.enterSession(ctx, sid, vid, clientPrefix(r), resume); err != nil {
			s.respondErr(w, r, err)
			return
		}
		if entered {
			if resume {
				break
			}
			if err := s.noteLeft(ctx, sid, left); err != nil {
				s.respondErr(w, r, err)
				return
			}
			break
		}
		next := "" // a session deleted meanwhile is not replaced: nothing moves from it
		if full && hop < maxReplaced {
			if next, err = s.replacement(ctx, sid, clientPrefix(r)); err != nil {
				s.respondErr(w, r, err)
				return
			}
		}
		if next == "" {
			left = sid
		}
		sid = next
	}
	if sid != owner {
		if token, err = s.st.IssueToken(ctx, sid); errors.Is(err, store.ErrTokensFull) {
			err = fail(http.StatusTooManyRequests, "rate-limited", "this session was resumed too often")
		}
		if err != nil {
			s.respondErr(w, r, err)
			return
		}
	}
	http.SetCookie(w, &http.Cookie{
		Name: s.cfg.CookieName, Value: token, Path: "/", HttpOnly: true,
		Secure:   s.cfg.SecureCookie || r.TLS != nil || s.cfg.CookieSameSite == http.SameSiteNoneMode,
		SameSite: s.cfg.CookieSameSite, MaxAge: int(s.st.Options().SessionTTL.Seconds()),
	})
	replaced, err := s.keptReplaced(ctx, sid)
	if err != nil {
		s.respondErr(w, r, err)
		return
	}
	s.steer(ctx, sid)
	writeJSON(w, http.StatusOK, SessionResponse{
		SID: sid, Nonce: nonce, RegistryVersion: contract.RegistryVersion,
		NonceExpiresAt: formatTime(s.now().Add(s.st.Options().NonceTTL)), Replaced: replaced,
	})
}

// keptReplaced returns the full sessions that sid replaced and that are still kept, oldest first.
// One that was deleted or reached its retention is left out, so a page never moves a payload
// into the new session from a session that no longer exists.
func (s *Service) keptReplaced(ctx context.Context, sid string) ([]string, error) {
	replaced, err := s.replacedSessions(ctx, sid)
	if err != nil {
		return nil, err
	}
	kept := []string{}
	for _, old := range replaced {
		if exists, err := s.sessionExists(ctx, old); err != nil {
			return nil, err
		} else if exists {
			kept = append(kept, old)
		}
	}
	return kept, nil
}

// enterSession prepares a session for a page: its record and retention, the visitor id of the
// request, a page nonce, the request's connection, and a reseal when any of these added evidence.
// It holds the session lock throughout, so a DELETE or a retention sweep sees all of it or none,
// and nothing is written to a session that was just deleted.
//
// resume is true for the session that the request's cookie names and for one that replaced it.
// Such a session is not entered when it was deleted since the request found it, or when it is
// full (sessionFull): entered is then false, and the caller goes on in another one (replacement).
func (s *Service) enterSession(ctx context.Context, sid, vid, prefix string, resume bool) (nonce string, entered, full bool, err error) {
	unlock := s.lockSession(sid)
	defer unlock()
	if resume {
		if _, exists, err := s.st.Session(ctx, sid); err != nil || !exists {
			return "", false, false, err
		}
		if full, err := s.sessionFull(ctx, sid); err != nil || full {
			return "", false, full, err
		}
	}
	sess, created, err := s.st.StartSession(ctx, sid)
	if err != nil {
		return "", false, false, err
	}
	if created && prefix != "" {
		if err := s.st.SetSessionNotes(ctx, sid, map[string]string{notePrefix: prefix}); err != nil {
			return "", false, false, err
		}
	}
	if err := s.scheduleRetention(ctx, sess); err != nil { // a session without evidence goes too
		return "", false, false, err
	}
	changed := created
	if vid != "" {
		// The id of a visitor cookie from an earlier opt-in: storage.persistence-audit (W9).
		if noted, err := s.noteVisitor(ctx, sid, vid); err != nil {
			s.log.Warn("record the first-party id", "sid", sid, "err", err)
		} else if noted {
			changed = true
		}
	}
	if nonce, err = s.st.IssueNonce(ctx, sid); err != nil {
		return "", false, false, err
	}
	s.keepMore(ctx, sid, nonceBytes) // counted, and never refused: a visit takes none past its hour
	if s.bindConn(ctx, sid) {
		changed = true
	}
	// The network layer of the visitor report arrives with the first request: seal what the
	// connection already shows (address, ClientHello, SYN, the request itself) before any payload.
	// A resumed session on a connection it already has shows nothing new: no reseal.
	if changed && s.resealSoon(ctx, resealSession, sid, false) {
		if _, _, err := s.rebuild(ctx, sid); err != nil {
			s.log.Error("rebuild bundle", "sid", sid, "err", err)
		}
	}
	return nonce, true, false, nil
}

// replacement returns the session in which the pages of a full session go on: the one that
// replaced it already, or a new one. Requests that come at the same time, or a retry whose first
// answer was lost, all get the same one, so deleting it or opting out of it reaches everything
// they store. The new session records the sessions it replaced (noteReplaced). It is "" when the
// full session was deleted meanwhile.
//
// The full session is kept for its own retention: its other pages still name it, and their
// payloads get 413 session-full, which moves them to the new session.
func (s *Service) replacement(ctx context.Context, full, prefix string) (string, error) {
	unlock := s.lockSession(full)
	defer unlock()
	if exists, err := s.sessionExists(ctx, full); err != nil || !exists {
		return "", err
	}
	if next, live, err := s.st.Replacement(ctx, full); err != nil || live {
		return next, err
	}
	next := store.NewID("s")
	winner, err := s.startReplacement(ctx, full, next, prefix)
	if err != nil || winner != next { // another process replaced it first
		ctx := context.WithoutCancel(ctx)
		if derr := errors.Join(s.st.DeleteSession(ctx, next), s.st.FinishDeletion(ctx, next)); derr != nil {
			s.log.Error("drop a session that replaced nothing", "sid", next, "err", derr)
		}
	}
	return winner, err
}

// startReplacement starts the session next in place of a full one and returns the session that
// replaced it: next, or the one of another process that did so first.
func (s *Service) startReplacement(ctx context.Context, full, next, prefix string) (string, error) {
	sess, _, err := s.st.StartSession(ctx, next)
	if err != nil {
		return "", err
	}
	if prefix != "" {
		if err := s.st.SetSessionNotes(ctx, next, map[string]string{notePrefix: prefix}); err != nil {
			return "", err
		}
	}
	if err := s.noteReplaced(ctx, next, full); err != nil {
		return "", err
	}
	if err := s.scheduleRetention(ctx, sess); err != nil {
		return "", err
	}
	if err := s.st.SetSessionNotes(ctx, full, map[string]string{noteFull: fullReplaced}); err != nil {
		return "", err
	}
	return s.st.ReplaceSession(ctx, full, next)
}

// holds reports whether the holder of the session owner's cookie ("" without one) holds sid too:
// it is that session, or one that it replaced. The replacement took the cookie's place in the
// browser, so no cookie names a replaced session any more.
func (s *Service) holds(ctx context.Context, owner, sid string) (bool, error) {
	if owner == "" || owner == sid {
		return owner != "", nil
	}
	replaced, err := s.replacedSessions(ctx, owner)
	return slices.Contains(replaced, sid), err
}

// visitOver reports whether a visitor session's visit is over. Such a session is one visit: when
// its hour ends it goes, or, once its visitor contributed it, stays as it is, so that the
// evidence of one bundle is all of one moment. Lab and synthetic sessions have no visit.
func (s *Service) visitOver(ctx context.Context, sid string) (bool, error) {
	if s.cfg.Origin != "visitor" {
		return false, nil
	}
	sess, ok, err := s.st.Session(ctx, sid)
	if err != nil || !ok {
		return false, err
	}
	from, err := s.retainedFrom(ctx, sess)
	return err == nil && !s.now().Before(from.Add(s.cfg.Retention)), err
}

// sessionOver reports whether a session takes no more payloads whatever room it has: its visit is
// over, or another session replaced it.
func (s *Service) sessionOver(ctx context.Context, sid string) (bool, error) {
	if over, err := s.visitOver(ctx, sid); err != nil || over {
		return over, err
	}
	notes, err := s.st.SessionNotes(ctx, sid)
	return err == nil && notes[noteFull] == fullReplaced, err
}

// outOfRoom reports whether a session takes no more payloads: its visit is over, it was replaced
// or refused a payload for lack of room (noteFull), or it holds its maximum of payloads or of
// payload bytes.
func (s *Service) outOfRoom(ctx context.Context, sid string) (bool, error) {
	if over, err := s.visitOver(ctx, sid); err != nil || over {
		return over, err
	}
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil || notes[noteFull] != "" {
		return err == nil, err
	}
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return false, err
	}
	var total int64
	for _, seg := range segs {
		total += seg.Bytes
	}
	return len(segs) >= s.cfg.Limits.MaxSessionSegments || total >= s.cfg.Limits.MaxSessionBytes, nil
}

// sessionFull reports whether a session takes no more evidence from the request: it has no room
// for payloads (outOfRoom), or it holds its maximum of connections and the request's connection is
// not one of them. The caller holds the session lock.
func (s *Service) sessionFull(ctx context.Context, sid string) (bool, error) {
	if out, err := s.outOfRoom(ctx, sid); err != nil || out {
		return out, err
	}
	if _, ok := store.ConnIDFrom(ctx); !ok {
		return false, nil
	}
	bound := false
	s.ofConn(ctx, sid, func(b *binding) { bound = b.bound })
	if bound {
		return false, nil
	}
	n, err := s.st.SessionConnCount(ctx, sid)
	return err == nil && n >= s.cfg.Limits.MaxSessionConns, err
}

// noteReplaced records on a new session the full session it replaced, and those that one
// replaced, so that deleting or opting out of the new session reaches all of them.
func (s *Service) noteReplaced(ctx context.Context, sid, old string) error {
	chain, err := s.replacedSessions(ctx, old)
	if err != nil {
		return err
	}
	chain = append(chain, old)
	if len(chain) > maxReplaced {
		chain = chain[len(chain)-maxReplaced:]
	}
	data, err := json.Marshal(chain)
	if err != nil {
		return err
	}
	return s.st.SetSessionNotes(ctx, sid, map[string]string{noteReplaced: string(data)})
}

// noteLeft has a new session reach what is left of one that is gone, when its deletion has not
// ended, and of those that this one replaced.
func (s *Service) noteLeft(ctx context.Context, sid, gone string) error {
	if gone == "" {
		return nil
	}
	if begun, err := s.st.Deleting(ctx, gone); err != nil || !begun {
		return err
	}
	return s.noteReplaced(ctx, sid, gone)
}

// replacedSessions returns the full sessions that a session replaced, oldest first.
func (s *Service) replacedSessions(ctx context.Context, sid string) ([]string, error) {
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil || notes[noteReplaced] == "" {
		return nil, err
	}
	var out []string
	if err := json.Unmarshal([]byte(notes[noteReplaced]), &out); err != nil {
		return nil, fmt.Errorf("ingest: the sessions that %s replaced: %w", sid, err)
	}
	return out, nil
}

// visitorLog returns the visitor ids recorded for a session, oldest first.
func (s *Service) visitorLog(ctx context.Context, sid string) ([]visitorNote, error) {
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil || notes[noteVisitors] == "" {
		return nil, err
	}
	var log []visitorNote
	if err := json.Unmarshal([]byte(notes[noteVisitors]), &log); err != nil {
		return nil, fmt.Errorf("ingest: the visitor ids of session %s: %w", sid, err)
	}
	return log, nil
}

// noteVisitor records the visitor id that the browser of a session holds, unless it is the one
// recorded last: storage.persistence-audit's firstPartyId (W9), derived from the visitor cookie,
// which only visitors who opted in hold. The cookie's secret value never enters the evidence.
// A session keeps at most maxVisitorIDs of them; later ones are not recorded. The caller holds
// the session lock and reseals when an id was recorded.
func (s *Service) noteVisitor(ctx context.Context, sid, vid string) (bool, error) {
	log, err := s.visitorLog(ctx, sid)
	if err != nil || len(log) >= maxVisitorIDs || (len(log) > 0 && log[len(log)-1].ID == vid) {
		return false, err
	}
	return true, s.setVisitorLog(ctx, sid, append(log, visitorNote{At: s.now(), ID: vid}))
}

// setVisitorLog replaces the visitor ids recorded for a session.
func (s *Service) setVisitorLog(ctx context.Context, sid string, log []visitorNote) error {
	value := ""
	if len(log) > 0 {
		data, err := json.Marshal(log)
		if err != nil {
			return err
		}
		value = string(data)
	}
	return s.st.SetSessionNotes(ctx, sid, map[string]string{noteVisitors: value})
}

// visitorObservations returns the visitor ids recorded for a session as the observations of
// network/first-party.jsonl, oldest first. serverRecords builds storage.persistence-audit from
// them (firstPartyRecord).
func (s *Service) visitorObservations(ctx context.Context, sid string) ([]store.Observation, error) {
	log, err := s.visitorLog(ctx, sid)
	if err != nil {
		return nil, err
	}
	out := make([]store.Observation, len(log))
	for i, v := range log {
		data, err := json.Marshal(map[string]string{"firstPartyId": v.ID})
		if err != nil {
			return nil, err
		}
		out[i] = store.Observation{Kind: FirstPartyKind, Signal: "storage.persistence-audit", At: v.At.UTC(), Data: data}
	}
	return out, nil
}
