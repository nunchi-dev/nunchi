package ingest

import (
	"context"
	"errors"
	"net/http"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// What a session has in the store is in memory, that of the server or of its Redis. Within a visit's
// hour the rates bound it. A session whose visitor opts in has it for a month, so what the opted-in
// sessions of one network have there has a bound of its own (Rates.KeptPerPrefix): everything that a
// session has counts at its opt-in, and what comes later as it comes. Past the bound an opt-in and a
// payload are refused, and so are probe observations; a connection gives up its captures.

// What records take in memory, with their keys and what else goes with them, beside the JSON that
// is counted as it is. They are more than what Redis takes.
const (
	// sessionBytes is for a session's own records (the largest are what it collected of every
	// signal, a re-visit test and its analysis), and those of keptConns connections without
	// captures.
	sessionBytes = 32 << 10
	// nonceBytes is for a page nonce.
	nonceBytes = 512
	// connBytes is for a connection.
	connBytes = 4 << 10
	// captureBytes is for a capture, or an observation, of a connection.
	captureBytes = 256
)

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

// keepSession has what a session has in the store count among what its network keeps, for an
// opt-in, and reports whether there is room for it. Without room nothing changes.
func (s *Service) keepSession(ctx context.Context, sid string) (bool, error) {
	unlock := s.lockSession(sid)
	defer unlock()
	if exists, err := s.sessionExists(ctx, sid); err != nil || !exists {
		return !exists, err // the opt-in finds that it is gone
	}
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil {
		return false, err
	}
	network := notes[notePrefix]
	if network == "" || notes[noteKept] != "" {
		return true, nil
	}
	// The mark first: what comes from here on counts by itself.
	if err := s.st.SetSessionNotes(ctx, sid, map[string]string{noteKept: "1"}); err != nil {
		return false, err
	}
	held, err := s.heldBytes(ctx, sid)
	if err == nil && s.reserveKept(ctx, network, held) {
		return true, nil
	}
	return false, errors.Join(err, s.st.SetSessionNotes(context.WithoutCancel(ctx), sid, map[string]string{noteKept: ""}))
}

// keepMore has size bytes more of a session count among what its network keeps, if they are kept
// (keepSession), and reports whether there is room for them.
func (s *Service) keepMore(ctx context.Context, sid string, size int64) bool {
	network, err := s.keepsFor(ctx, sid)
	if err != nil {
		s.log.Warn("rate limit check failed", "name", "kept-prefix", "err", err)
		return true
	}
	return network == "" || s.reserveKept(ctx, network, size)
}

// keepsFor returns the network that a session counts for among what is kept, or "".
func (s *Service) keepsFor(ctx context.Context, sid string) (string, error) {
	notes, err := s.st.SessionNotes(ctx, sid)
	if err != nil || notes[noteKept] == "" {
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
