package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"regexp"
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

// IssueToken creates a 256-bit secret token for a session's cookie.
func (s *Store) IssueToken(ctx context.Context, sid string) (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	token := "t_" + base64.RawURLEncoding.EncodeToString(raw[:])
	if err := s.b.Set(ctx, tokenKey(token), []byte(sid), s.opt.SessionTTL); err != nil {
		return "", err
	}
	return token, s.b.Set(ctx, sessKey(sid, ":token"), []byte(tokenKey(token)), s.opt.SessionTTL)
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
