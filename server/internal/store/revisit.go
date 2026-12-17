package store

import (
	"context"
	"errors"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/match"
)

// Re-visit tests (docs/specs/demo-api.md, "POST /v1/revisit-tests"): a test saves the fingerprint
// of a session for 15 minutes, never past the session's retention. It keeps no raw values: each
// identifier layer's algorithm, missing components and value, each signal's L1 hash with its
// normalisation and version, digests of what "changed" compares, and the session's matching
// profile sealed (match.Profile.Seal): digests but for three values that match-v0 compares by more
// than their equality.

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
	// Profile is nil when the session had no bundle or analysis to build one, and in a test saved
	// before match-v0 answered tests.
	Profile *match.Profile `json:"profile,omitempty"`
}

// RevisitState says whether a test is open, expired (its fingerprint is deleted) or unknown.
type RevisitState int

// Values of RevisitState.
const (
	RevisitUnknown RevisitState = iota
	RevisitOpen
	RevisitExpired
)

// revisitKnownFor keeps a test id after its fingerprint is deleted, also by the retention sweep, so
// that a late request gets "expired" rather than "unknown". A visitor's deletion takes it along.
const revisitKnownFor = 24 * time.Hour

func revisitKey(id, suffix string) string { return "revisit:" + part(id) + suffix }

// MaxRevisits is how many tests a session saves, one after the other.
const MaxRevisits = 16

// ErrRevisitsFull reports a session that saved MaxRevisits tests.
var ErrRevisitsFull = errors.New("store: the session saved its maximum of re-visit tests")

// RevisitCount returns how many tests a session has saved.
func (s *Store) RevisitCount(ctx context.Context, sid string) (int, error) {
	return s.b.CountMembers(ctx, sessKey(sid, ":revisits"))
}

// SaveRevisit stores a session's test, replacing (and expiring) the previous one. A session saves
// MaxRevisits of them (ErrRevisitsFull), and they go with it.
func (s *Store) SaveRevisit(ctx context.Context, sid string, t RevisitTest) error {
	if n, err := s.RevisitCount(ctx, sid); err != nil {
		return err
	} else if n >= MaxRevisits {
		return ErrRevisitsFull
	}
	kept, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return err
	}
	if err := s.b.AddMembers(ctx, sessKey(sid, ":revisits"), kept, t.ID); err != nil {
		return err
	}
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
	if err := s.b.Set(ctx, sessKey(sid, ":revisit"), []byte(t.ID), ttl); err != nil {
		return err
	}
	// The session may have been deleted meanwhile.
	if _, live, err := s.Session(ctx, sid); err != nil || live {
		return err
	}
	ctx = context.WithoutCancel(ctx)
	return errors.Join(ErrSessionClosed,
		s.b.Del(ctx, revisitKey(t.ID, ""), revisitKey(t.ID, ":known"), sessKey(sid, ":revisit")),
		s.b.RemoveMembers(ctx, sessKey(sid, ":revisits"), t.ID))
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

// revisitKeys returns the keys of every test that a session saved, for its deletion. When its
// retention has ended, the tests' ids are not among them: they end by themselves (revisitKnownFor).
func (s *Store) revisitKeys(ctx context.Context, sid string, expired bool) (keys []string, err error) {
	ids, err := s.b.Members(ctx, sessKey(sid, ":revisits"))
	for _, id := range ids {
		if keys = append(keys, revisitKey(id, "")); !expired {
			keys = append(keys, revisitKey(id, ":known"))
		}
	}
	return keys, err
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
