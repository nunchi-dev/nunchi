package stun

import (
	"testing"
	"time"
)

func tx(method, username string) Transaction {
	return Transaction{Type: TypeMessage, Method: method, Username: username, Attribution: Unattributed}
}

func TestAttributorAttributesPendingAndLaterRequests(t *testing.T) {
	a := newAttributor(5*time.Second, 60*time.Second)
	t0 := time.Unix(1000, 0)
	key := "192.0.2.1:3478|198.51.100.7:50000"
	user := "1767225600:" + testNonce

	if out := a.packet(key, tx("Binding", ""), t0); len(out) != 0 {
		t.Fatalf("binding emitted before attribution: %+v", out)
	}
	if out := a.packet(key, tx("Allocate", user), t0.Add(100*time.Millisecond)); len(out) != 0 {
		t.Fatalf("allocate emitted before attribution: %+v", out)
	}
	out := a.verified(key, testNonce, user, t0.Add(110*time.Millisecond))
	if len(out) != 2 {
		t.Fatalf("verified released %d records, want 2", len(out))
	}
	if out[0].nonce != testNonce || out[0].tx.Attribution != AttributedBySource || !out[0].at.Equal(t0) {
		t.Errorf("binding: %+v", out[0])
	}
	if out[1].tx.Attribution != AttributedByCredential {
		t.Errorf("allocate: %+v", out[1])
	}

	later := a.packet(key, tx("Binding", ""), t0.Add(30*time.Second))
	if len(later) != 1 || later[0].nonce != testNonce {
		t.Fatalf("request inside the window not attributed: %+v", later)
	}
	if out := a.packet(key, tx("Binding", ""), t0.Add(61*time.Second)); len(out) != 0 {
		t.Fatalf("request after the window attributed: %+v", out)
	}
}

func TestAttributorReleasesUnclaimedRequests(t *testing.T) {
	a := newAttributor(5*time.Second, time.Minute)
	t0 := time.Unix(1000, 0)
	a.packet("p|c1", tx("Binding", ""), t0)
	a.packet("p|c2", tx("Binding", ""), t0.Add(4*time.Second))
	out := a.expire(t0.Add(5 * time.Second))
	if len(out) != 1 || out[0].nonce != "" || out[0].tx.Attribution != Unattributed || !out[0].at.Equal(t0) {
		t.Fatalf("expire = %+v", out)
	}
	if rest := a.drain(); len(rest) != 1 {
		t.Fatalf("drain = %+v", rest)
	}
}

func TestAttributorBoundsMemory(t *testing.T) {
	a := newAttributor(time.Second, time.Minute)
	a.maxKeys, a.maxPerKey = 2, 2
	t0 := time.Unix(1000, 0)
	a.packet("k1", tx("Binding", ""), t0)
	a.packet("k2", tx("Binding", ""), t0)
	if out := a.packet("k3", tx("Binding", ""), t0); len(out) != 1 {
		t.Fatalf("over maxKeys: %+v", out)
	}
	a.packet("k1", tx("Binding", ""), t0)
	if out := a.packet("k1", tx("Binding", ""), t0); len(out) != 1 {
		t.Fatalf("over maxPerKey: %+v", out)
	}
}
