package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// What a session has in the store is in memory, that of the server or of its Redis. Within a visit's
// hour the rates bound it. A session whose visitor opts in has it for a month, so what the opted-in
// sessions of one network have there has a bound of its own (Rates.KeptPerPrefix): everything that a
// session has counts at its opt-in, and what comes later as it comes, while its visitor does not opt
// out. Past the bound an opt-in and a payload are refused, and so are probe observations; a
// connection gives up its captures.

// What records take in memory, with their keys and what else goes with them, beside the JSON that
// is counted as it is. They are more than what Redis takes.
const (
	// sessionBytes is for a session's own records (the largest are what it collected of every
	// signal, a re-visit test and its analysis), and those of keptConns connections without
	// captures.
	sessionBytes = 32 << 10
	// nonceBytes is for a page nonce, visitorBytes for a visitor id that a session is filed under,
	// and revisitBytes for a re-visit test's id and keys. The test itself counts as its JSON
	// (revisitTestBytes): its sealed profile can take tens of KiB, a session keeps one test at a
	// time (store.SaveRevisit), and a test that replaces another is counted as well.
	nonceBytes, visitorBytes, revisitBytes = 512, 512, 512
	// connBytes is for a connection.
	connBytes = 4 << 10
	// captureBytes is for a capture, or an observation, of a connection.
	captureBytes = 256
	// feedItemBytes is for an item of the bundle feed, which stays there for 32 days.
	feedItemBytes = 512
)

// againItems is how many feed items a visitor makes who opts out and then in again: the opt-out
// and its reseal, the opt-in and its reseal. The first opt-in counts all that the session has, and
// its items fit in that; an opt-in after an opt-out counts nothing of the session again
// (noteKeptBytes), so it counts these, or the feed would grow without a bound (issue #76).
const againItems = 4

// keptConns is how many connections a session of a network without room takes.
const keptConns = 4

// heldBytes is about what a session has in the store. The caller holds the session lock.
func (s *Service) heldBytes(ctx context.Context, sid string) (int64, error) {
	held := int64(sessionBytes)
	count, size, err := s.st.ObservedSize(ctx, sid)
	if err != nil {
		return 0, err
	}
	held += max(size, count*observationBytes)
	nonces, err := s.st.SessionNonces(ctx, sid)
	if err != nil {
		return 0, err
	}
	held += int64(len(nonces)) * nonceBytes
	visitors, err := s.st.VisitorCount(ctx, sid)
	if err != nil {
		return 0, err
	}
	revisits, err := s.st.RevisitCount(ctx, sid)
	if err != nil {
		return 0, err
	}
	held += int64(visitors)*visitorBytes + int64(revisits)*revisitBytes
	if test, open, err := s.st.SessionRevisit(ctx, sid); err != nil {
		return 0, err
	} else if open {
		held += revisitTestBytes(test)
	}
	segs, err := s.st.Segments(ctx, sid)
	if err != nil {
		return 0, err
	}
	for _, seg := range segs {
		held += segmentBytes(seg)
	}
	conns, err := s.st.SessionConns(ctx, sid)
	if err != nil {
		return 0, err
	}
	for _, rec := range conns {
		held += connHeld(rec)
	}
	return held, nil
}

// connHeld is about what a connection has in the store.
func connHeld(rec store.ConnRecord) int64 {
	held := int64(connBytes)
	for _, c := range rec.Captures {
		held += captureBytes + int64(len(c.Meta))
	}
	for _, o := range rec.Observations {
		held += captureBytes + int64(len(o.Data))
	}
	return held
}

// reserveKept reports whether a network may keep so many bytes more (Rates.KeptPerPrefix).
func (s *Service) reserveKept(ctx context.Context, network string, size int64) bool {
	ok, err := s.st.Reserve(ctx, "kept-prefix", network, size, s.cfg.Rates.KeptPerPrefix, s.cfg.RetentionContributed)
	if err != nil {
		s.log.Warn("rate limit check failed", "name", "kept-prefix", "err", err)
		return true
	}
	return ok
}

// errKept is the answer to a request that its network has no room for.
func (s *Service) errKept() *httpError {
	return &httpError{status: http.StatusTooManyRequests, code: "rate-limited",
		detail: "this network contributes as much as it may", retryAfter: s.windowLeft(s.cfg.RetentionContributed)}
}

// keepSession has what a session has in the store, and did not count before, count among what its
// network keeps, for an opt-in. again is for an opt-in after an opt-out, which counts the feed items
// that the two make as well (againItems). Without room it is refused (errKept), and nothing changes.
// giveBack is for an opt-in that fails after all. The caller holds the session lock.
func (s *Service) keepSession(ctx context.Context, sid string, again bool) (giveBack func(), err error) {
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil {
		return nil, err
	}
	network := notes[notePrefix]
	if network == "" {
		return func() {}, nil
	}
	held, err := s.heldBytes(ctx, sid)
	if err != nil {
		return nil, err
	}
	counted, _ := strconv.ParseInt(notes[noteKept], 10, 64)
	more := max(held-counted, 0)
	if again {
		more += againItems * feedItemBytes
	}
	if !s.reserveKept(ctx, network, more) {
		return nil, s.errKept()
	}
	giveBack = func() {
		ctx := context.WithoutCancel(ctx)
		err := s.st.GiveBack(ctx, "kept-prefix", network, more, s.cfg.RetentionContributed)
		if err := errors.Join(err, s.st.SetSessionNotes(ctx, sid, map[string]string{noteKept: notes[noteKept]})); err != nil {
			s.log.Error("give back what a failed opt-in reserved", "sid", sid, "err", err)
		}
	}
	if err := s.st.SetSessionNotes(ctx, sid, map[string]string{noteKept: strconv.FormatInt(max(held, counted), 10)}); err != nil {
		giveBack()
		return nil, err
	}
	return giveBack, nil
}

// noteKeptBytes notes what a session has in the store when its visitor opts out: that has counted
// by now, and does not count again if the visitor opts in again. The caller holds the session lock.
func (s *Service) noteKeptBytes(ctx context.Context, sid string) error {
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil {
		return err
	}
	held, err := s.heldBytes(ctx, sid)
	if err != nil {
		return err
	}
	counted, _ := strconv.ParseInt(notes[noteKept], 10, 64)
	return s.st.SetSessionNotes(ctx, sid, map[string]string{noteKept: strconv.FormatInt(max(held, counted), 10)})
}

// fileVisitor files a session under the visitor id that its opt-in issues or renews.
func (s *Service) fileVisitor(ctx context.Context, vid, sid string) error {
	unlock := s.lockSession(sid)
	defer unlock()
	if exists, err := s.sessionExists(ctx, sid); err != nil {
		return err
	} else if !exists {
		return errNoSession
	}
	known, err := s.st.HasVisitor(ctx, vid, sid)
	if err != nil {
		return err
	}
	if !known {
		if n, err := s.st.VisitorCount(ctx, sid); err != nil {
			return err
		} else if n >= store.MaxVisitors {
			return s.errVisitFull("this visit has opted in under as many visitor ids as it may")
		}
		if !s.keepMore(ctx, sid, visitorBytes) {
			return s.errKept()
		}
	}
	return s.st.AddVisitorSession(ctx, vid, sid, s.cfg.RetentionContributed+time.Hour)
}

// saveRevisit saves a re-visit test of a session.
func (s *Service) saveRevisit(ctx context.Context, sid string, test store.RevisitTest) error {
	unlock := s.lockSession(sid)
	defer unlock()
	if exists, err := s.sessionExists(ctx, sid); err != nil {
		return err
	} else if !exists {
		return errNoSession
	}
	if n, err := s.st.RevisitCount(ctx, sid); err != nil {
		return err
	} else if n >= store.MaxRevisits {
		return s.errVisitFull("this visit has saved as many re-visit tests as it may")
	}
	if !s.keepMore(ctx, sid, revisitBytes+revisitTestBytes(test)) {
		return s.errKept()
	}
	return s.st.SaveRevisit(ctx, sid, test)
}

// revisitTestBytes is about what a re-visit test takes in the store: its JSON.
func revisitTestBytes(test store.RevisitTest) int64 {
	b, err := json.Marshal(test)
	if err != nil {
		return 0
	}
	return int64(len(b))
}

// errVisitFull is the answer to a request of which a session takes no more.
func (s *Service) errVisitFull(detail string) *httpError {
	return &httpError{status: http.StatusTooManyRequests, code: "rate-limited", detail: detail, retryAfter: s.cfg.Retention}
}

// keepMore has size bytes more of a session count among what its network keeps, if they are kept
// (keepsFor), and reports whether there is room for them.
func (s *Service) keepMore(ctx context.Context, sid string, size int64) bool {
	network, err := s.keepsFor(ctx, sid)
	if err != nil {
		s.log.Warn("rate limit check failed", "name", "kept-prefix", "err", err)
		return true
	}
	return network == "" || s.reserveKept(ctx, network, size)
}

// keepsFor returns the network that a session counts for among what is kept, or "" for one whose
// visitor has not opted in, or has opted out again: that is kept for its hour.
func (s *Service) keepsFor(ctx context.Context, sid string) (string, error) {
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil || notes[noteKept] == "" {
		return "", err
	}
	if is, err := s.st.Contribution(ctx, sid); err != nil || !is {
		return "", err
	}
	return notes[notePrefix], nil
}

// keepConn is keepMore for a connection that is to be bound to a session, and reports whether it
// is. Without room the connection gives up its captures, which count among those that it dropped,
// and the session takes no more than keptConns. A connection that another session uses keeps its
// captures, and is not bound.
func (s *Service) keepConn(ctx context.Context, sid, connID string) (bool, error) {
	network, err := s.keepsFor(ctx, sid)
	if err != nil || network == "" {
		return err == nil, err
	}
	if bound, err := s.st.ConnBound(ctx, connID, sid); err != nil || bound {
		return bound, err
	}
	rec, ok, err := s.st.ConnRecord(ctx, connID)
	if err != nil || !ok {
		return err == nil, err // it is gone: binding it says so
	}
	if s.reserveKept(ctx, network, connHeld(rec)) {
		return true, nil
	}
	if n, err := s.st.SessionConnCount(ctx, sid); err != nil || n >= keptConns {
		return false, err
	}
	return s.st.DropCaptures(ctx, connID)
}
