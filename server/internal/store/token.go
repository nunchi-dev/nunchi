package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"regexp"
	"slices"
	"time"
)

// Session credentials. A session has a public id (the sid that payloads, bundles and reports
// carry) and a secret token that only its cookie holds. The store keeps the SHA-256 of a token,
// never the token itself, so a copy of the store reveals no live credential; looking a token up by
// its digest also avoids comparing secrets.

// TokenRE matches the cookie tokens that IssueToken creates.
var TokenRE = regexp.MustCompile(`^t_[A-Za-z0-9_-]{43}$`)

func tokenKey(token string) string {
	sum := sha256.Sum256([]byte(token))
	return "token:" + hex.EncodeToString(sum[:])
}

// IssueToken creates a 256-bit secret token for a session's cookie. A session may have several:
// requests that start the replacement of one full session at the same time each get their own, and
// every one of them works (ReplaceSession).
func (s *Store) IssueToken(ctx context.Context, sid string) (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	token := "t_" + base64.RawURLEncoding.EncodeToString(raw[:])
	if err := s.b.Set(ctx, tokenKey(token), []byte(sid), s.opt.SessionTTL); err != nil {
		return "", err
	}
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return "", err
	}
	return token, s.b.AddMembers(ctx, sessKey(sid, ":tokens"), ttl, tokenKey(token))
}

// TokenSession returns the session of a cookie token and extends the token's life to the session
// TTL.
func (s *Store) TokenSession(ctx context.Context, token string) (string, bool, error) {
	if !TokenRE.MatchString(token) {
		return "", false, nil
	}
	key := tokenKey(token)
	v, ok, err := s.b.Get(ctx, key)
	if err != nil || !ok {
		return "", false, err
	}
	return string(v), true, s.b.Expire(ctx, key, s.opt.SessionTTL)
}

// ReplaceSession records that the session next goes on where the full session sid ended, unless
// another session that still exists does so already. It returns the one that does, so requests
// that replace one session at the same time all learn the same replacement.
func (s *Store) ReplaceSession(ctx context.Context, sid, next string) (string, error) {
	ttl, err := s.sessionTTL(ctx, sid)
	if err != nil {
		return "", err
	}
	key := sessKey(sid, ":replaced-by")
	for attempt := 0; attempt < 3; attempt++ {
		if set, err := s.b.SetNX(ctx, key, []byte(next), ttl); err != nil || set {
			return next, err
		}
		cur, ok, err := s.Replacement(ctx, sid)
		if err != nil || ok {
			return cur, err
		}
		if cur != "" { // deleted since: next takes its place
			if _, err := s.b.CompareAndDelete(ctx, key, []byte(cur)); err != nil {
				return "", err
			}
		}
	}
	return "", errors.New("store: the session's replacement keeps changing")
}

// Replacement returns the session that replaced a full session, and whether it still exists.
func (s *Store) Replacement(ctx context.Context, sid string) (string, bool, error) {
	next, ok, err := s.b.Get(ctx, sessKey(sid, ":replaced-by"))
	if err != nil || !ok {
		return "", false, err
	}
	_, live, err := s.Session(ctx, string(next))
	return string(next), live, err
}

// SetContribution records whether the visitor of a session opted in to the research dataset.
func (s *Store) SetContribution(ctx context.Context, sid string, contributes bool) error {
	v := []byte("0")
	if contributes {
		v = []byte("1")
	}
	return s.b.Set(ctx, sessKey(sid, ":contributes"), v, s.opt.RetainTTL)
}

// Contribution reports whether the visitor of a session opted in to the research dataset.
func (s *Store) Contribution(ctx context.Context, sid string) (bool, error) {
	v, ok, err := s.b.Get(ctx, sessKey(sid, ":contributes"))
	return ok && string(v) == "1", err
}

// Visitors. A visitor who opts in to the research dataset holds a secret token in the nunchi_vid
// cookie. Bundles and reports carry only the firstPartyId derived from it, and the store files the
// contributed sessions under that id. The cookie, not the id, reaches them again: withdrawing and
// deleting reach every session a visitor contributed, after the session cookie is long gone.

func visitorKey(id string) string { return "visitor:{" + part(id) + "}" }

// AddVisitorSession files a contributed session under its visitor's firstPartyId for ttl (the
// contribution's retention).
func (s *Store) AddVisitorSession(ctx context.Context, id, sid string, ttl time.Duration) error {
	return s.b.AddMembers(ctx, visitorKey(id), ttl, sid)
}

// VisitorSessions lists the sessions filed under a visitor's firstPartyId, sorted. A listed
// session may be gone already; callers check it.
func (s *Store) VisitorSessions(ctx context.Context, id string) ([]string, error) {
	sids, err := s.b.Members(ctx, visitorKey(id))
	slices.Sort(sids)
	return sids, err
}

// RemoveVisitorSession drops one session from a visitor's list.
func (s *Store) RemoveVisitorSession(ctx context.Context, id, sid string) error {
	return s.b.RemoveMembers(ctx, visitorKey(id), sid)
}

// ForgetVisitor drops a visitor's list.
func (s *Store) ForgetVisitor(ctx context.Context, id string) error {
	return s.b.Del(ctx, visitorKey(id))
}
