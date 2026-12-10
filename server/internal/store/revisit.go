package store

import (
	"context"
	"time"
)

// Re-visit tests (docs/specs/demo-api.md, "POST /v1/revisit-tests"): a test saves the fingerprint
// of a session for 15 minutes, never past the session's retention. It keeps no raw values: each
// identifier layer's algorithm, missing components and value, each signal's L1 hash with its
// normalisation and version, and digests of what "changed" compares.

// LayerPrint is an identifier layer as a re-visit test saves it.
type LayerPrint struct {
	Algo    string   `json:"algo"`
	Missing []string `json:"missing"`
	Value   *string  `json:"value"`
}

// SignalPrint is a signal's L1 hash with the normalisation and version it was computed with.
type SignalPrint struct {
	Hash string `json:"hash"`
	Norm string `json:"norm"`
	V    int    `json:"v"`
}

// RevisitTest is a saved fingerprint. SessionDigest, IPDigest, PrefixDigest and UADigest are
// SHA-256 digests of the saving session's id, address, address prefix and User-Agent: enough to
// say what changed, without a link between the two sessions or a raw value.
type RevisitTest struct {
	ID            string                 `json:"id"`
	CreatedAt     time.Time              `json:"createdAt"`
	ExpiresAt     time.Time              `json:"expiresAt"`
	Layers        map[string]LayerPrint  `json:"layers"`
	Signals       map[string]SignalPrint `json:"signals"`
	SessionDigest string                 `json:"sessionDigest"`
	IPDigest      string                 `json:"ipDigest,omitempty"`
	PrefixDigest  string                 `json:"prefixDigest,omitempty"`
	UADigest      string                 `json:"uaDigest,omitempty"`
}

// RevisitState says whether a test is open, expired (its fingerprint is deleted) or unknown.
type RevisitState int

// Values of RevisitState.
const (
	RevisitUnknown RevisitState = iota
	RevisitOpen
	RevisitExpired
)

// revisitKnownFor keeps a test id after its fingerprint is deleted, so that a late request gets
// "expired" rather than "unknown".
const revisitKnownFor = 24 * time.Hour

func revisitKey(id, suffix string) string { return "revisit:" + part(id) + suffix }

// SaveRevisit stores a session's test, replacing (and expiring) the previous one.
func (s *Store) SaveRevisit(ctx context.Context, sid string, t RevisitTest) error {
	if prev, ok, err := s.b.Get(ctx, sessKey(sid, ":revisit")); err != nil {
		return err
	} else if ok {
		if err := s.b.Del(ctx, revisitKey(string(prev), "")); err != nil {
			return err
		}
	}
	ttl := t.ExpiresAt.Sub(s.now())
	if ttl <= 0 {
		ttl = time.Second
	}
	if err := s.b.Set(ctx, revisitKey(t.ID, ""), mustJSON(t), ttl); err != nil {
		return err
	}
	if err := s.b.Set(ctx, revisitKey(t.ID, ":known"), []byte("1"), ttl+revisitKnownFor); err != nil {
		return err
	}
	return s.b.Set(ctx, sessKey(sid, ":revisit"), []byte(t.ID), ttl)
}

// Revisit returns an open test, or says it expired or is unknown.
func (s *Store) Revisit(ctx context.Context, id string) (RevisitTest, RevisitState, error) {
	t, ok, err := getJSON[RevisitTest](ctx, s.b, revisitKey(id, ""))
	if err != nil {
		return t, RevisitUnknown, err
	}
	if ok && s.now().Before(t.ExpiresAt) {
		return t, RevisitOpen, nil
	}
	if _, known, err := s.b.Get(ctx, revisitKey(id, ":known")); err != nil || known {
		return RevisitTest{}, RevisitExpired, err
	}
	return RevisitTest{}, RevisitUnknown, nil
}

// SessionRevisit returns the open test a session saved.
func (s *Store) SessionRevisit(ctx context.Context, sid string) (RevisitTest, bool, error) {
	id, ok, err := s.b.Get(ctx, sessKey(sid, ":revisit"))
	if err != nil || !ok {
		return RevisitTest{}, false, err
	}
	t, state, err := s.Revisit(ctx, string(id))
	return t, state == RevisitOpen, err
}

// deleteRevisit removes a session's test entirely (DELETE /v1/report, the retention sweep).
func (s *Store) deleteRevisit(ctx context.Context, sid string) ([]string, error) {
	id, ok, err := s.b.Get(ctx, sessKey(sid, ":revisit"))
	if err != nil || !ok {
		return nil, err
	}
	return []string{revisitKey(string(id), ""), revisitKey(string(id), ":known")}, nil
}

// RetireAnalysis moves a session's analysis aside when its inputs changed: it is no longer sealed
// or listed, but the report keeps showing its layers until the next analysis arrives, so a layer
// never returns to null within a session.
func (s *Store) RetireAnalysis(ctx context.Context, sid string) error {
	a, ok, err := s.Analysis(ctx, sid)
	if err != nil || !ok {
		return err
	}
	if err := s.b.Set(ctx, sessKey(sid, ":analysis:previous"), mustJSON(a), s.opt.RetainTTL); err != nil {
		return err
	}
	return s.DropAnalysis(ctx, sid)
}

// PreviousAnalysis returns the analysis retired last.
func (s *Store) PreviousAnalysis(ctx context.Context, sid string) (Analysis, bool, error) {
	return getJSON[Analysis](ctx, s.b, sessKey(sid, ":analysis:previous"))
}
