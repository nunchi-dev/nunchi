package store

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestTokens(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		token, err := s.IssueToken(ctx, "s_public_id_0001")
		if err != nil || !TokenRE.MatchString(token) || strings.Contains(token, "s_public") {
			t.Fatalf("IssueToken = %q, %v", token, err)
		}
		if sid, ok, err := s.TokenSession(ctx, token); err != nil || !ok || sid != "s_public_id_0001" {
			t.Fatalf("TokenSession = %q, %v, %v", sid, ok, err)
		}
		// Only the digest is a key: neither the token nor the public id finds the session.
		if _, ok, _ := s.b.Get(ctx, "token:"+token); ok {
			t.Error("the token itself is stored as a key")
		}
		for _, bad := range []string{"s_public_id_0001", "t_short", token + "x", ""} {
			if _, ok, _ := s.TokenSession(ctx, bad); ok {
				t.Errorf("TokenSession(%q) found a session", bad)
			}
		}
		// A lookup extends the token to the session TTL.
		advance(s.opt.SessionTTL - time.Hour)
		if _, ok, _ := s.TokenSession(ctx, token); !ok {
			t.Fatal("token expired early")
		}
		advance(2 * time.Hour)
		if _, ok, _ := s.TokenSession(ctx, token); !ok {
			t.Error("a used token was not extended")
		}

		if c, err := s.Contribution(ctx, "s_public_id_0001"); err != nil || c {
			t.Errorf("default contribution = %v, %v", c, err)
		}
		_ = s.SetContribution(ctx, "s_public_id_0001", true)
		if c, _ := s.Contribution(ctx, "s_public_id_0001"); !c {
			t.Error("contribution not recorded")
		}
		_ = s.SetContribution(ctx, "s_public_id_0001", false)
		if c, _ := s.Contribution(ctx, "s_public_id_0001"); c {
			t.Error("withdrawn contribution still recorded")
		}
	})
}
