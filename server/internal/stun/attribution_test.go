package stun

import (
	"fmt"
	"net/netip"
	"testing"
	"time"
)

var (
	visitorIP = netip.MustParsePrefix("198.51.100.0/24")
	floodIP   = netip.MustParsePrefix("203.0.113.0/24")
)

func tx(method, username string) Transaction {
	return Transaction{Type: TypeMessage, Method: method, Username: username, Attribution: Unattributed}
}

func TestAttributorAttributesPendingAndLaterRequests(t *testing.T) {
	a := newAttributor(5*time.Second, 60*time.Second)
	t0 := time.Unix(1000, 0)
	key := "192.0.2.1:3478|198.51.100.7:50000"
	user := "1767225600:" + testNonce

	if out := a.packet(key, visitorIP, tx("Binding", ""), t0); len(out) != 0 {
		t.Fatalf("binding emitted before attribution: %+v", out)
	}
	if out := a.packet(key, visitorIP, tx("Allocate", user), t0.Add(100*time.Millisecond)); len(out) != 0 {
		t.Fatalf("allocate emitted before attribution: %+v", out)
	}
	out := a.verified(key, visitorIP, testNonce, user, t0.Add(110*time.Millisecond))
	if len(out) != 2 {
		t.Fatalf("verified released %d records, want 2", len(out))
	}
	if out[0].nonce != testNonce || out[0].tx.Attribution != AttributedBySource || !out[0].at.Equal(t0) {
		t.Errorf("binding: %+v", out[0])
	}
	if out[1].tx.Attribution != AttributedByCredential {
		t.Errorf("allocate: %+v", out[1])
	}

	later := a.packet(key, visitorIP, tx("Binding", ""), t0.Add(30*time.Second))
	if len(later) != 1 || later[0].nonce != testNonce {
		t.Fatalf("request inside the window not attributed: %+v", later)
	}
	if out := a.packet(key, visitorIP, tx("Binding", ""), t0.Add(61*time.Second)); len(out) != 0 {
		t.Fatalf("request after the window attributed: %+v", out)
	}
}

func TestAttributorReleasesUnclaimedRequests(t *testing.T) {
	a := newAttributor(5*time.Second, time.Minute)
	t0 := time.Unix(1000, 0)
	a.packet("p|c1", visitorIP, tx("Binding", ""), t0)
	a.packet("p|c2", visitorIP, tx("Binding", ""), t0.Add(4*time.Second))
	out := a.expire(t0.Add(5 * time.Second))
	if len(out) != 1 || out[0].nonce != "" || out[0].tx.Attribution != Unattributed || !out[0].at.Equal(t0) {
		t.Fatalf("expire = %+v", out)
	}
	if rest := a.drain(); len(rest) != 1 {
		t.Fatalf("drain = %+v", rest)
	}
}

func TestAttributorBoundsMemory(t *testing.T) {
	a := newAttributorLimits(time.Second, time.Minute, 2, 2, 8, 2)
	t0 := time.Unix(1000, 0)
	a.packet("k1", visitorIP, tx("Binding", ""), t0)
	a.packet("k2", visitorIP, tx("Binding", ""), t0)
	// A full table makes room by releasing its oldest source, unattributed, instead of refusing
	// the new one.
	if out := a.packet("k3", visitorIP, tx("Binding", ""), t0); len(out) != 1 || out[0].nonce != "" {
		t.Fatalf("over the source limit: %+v", out)
	}
	if out := a.verified("k3", visitorIP, testNonce, "u", t0); len(out) != 1 || out[0].nonce != testNonce {
		t.Fatalf("newest source not kept: %+v", out)
	}
	a.packet("k2", visitorIP, tx("Binding", ""), t0)
	if out := a.packet("k2", visitorIP, tx("Binding", ""), t0); len(out) != 1 {
		t.Fatalf("over maxPerKey: %+v", out)
	}
}

// A flood of junk Binding requests (distinct source ports or spoofed addresses) used to fill the
// pending table, after which every new source, visitors included, was dropped unattributed. Now
// the flood only ages out its own oldest entries.
func TestAttributorSurvivesFlood(t *testing.T) {
	a := newAttributorLimits(5*time.Second, time.Minute, 64, 64, 16, 4)
	t0 := time.Unix(1000, 0)
	visitor := "192.0.2.1:3478|198.51.100.7:50000"
	a.packet(visitor, visitorIP, tx("Binding", ""), t0)
	// One flooding host: its keys never take more than its per-IP share.
	for i := range 10000 {
		a.packet(fmt.Sprintf("192.0.2.1:3478|203.0.113.9:%d", i), floodIP, tx("Binding", ""), t0)
	}
	if n := a.pending.Len(); n != 17 {
		t.Fatalf("pending sources %d, want 16 of the flood plus the visitor", n)
	}
	out := a.verified(visitor, visitorIP, testNonce, "u", t0.Add(100*time.Millisecond))
	if len(out) != 1 || out[0].nonce != testNonce {
		t.Fatalf("visitor's Binding lost to the flood: %+v", out)
	}
	// Spoofed sources (a new IP each time) churn through the table but cannot block the next
	// visitor: it still gets a slot and keeps it until claimed, unless capacity new sources arrive
	// within its round trip.
	for i := range 10000 {
		ip := netip.AddrFrom4([4]byte{10, byte(i >> 8), byte(i), 1}) // a /24 each
		p, _ := ip.Prefix(24)
		a.packet(fmt.Sprintf("p|%s:1", ip), p, tx("Binding", ""), t0)
	}
	next := "192.0.2.1:3478|198.51.100.8:40000"
	a.packet(next, netip.MustParsePrefix("198.51.101.0/24"), tx("Binding", ""), t0)
	if out := a.verified(next, netip.MustParsePrefix("198.51.101.0/24"), testNonce, "u", t0); len(out) != 1 {
		t.Fatalf("visitor after the flood not tracked: %+v", out)
	}
	if a.pending.Len() > 64 || a.recent.Len() > 64 {
		t.Fatalf("tables grew past their bounds: %d pending, %d recent", a.pending.Len(), a.recent.Len())
	}
}

// One TURN credential is enough to authenticate from any number of addresses (spoofed, or rotated
// within an IPv6 /64). Without a cap, 16384 such authentications flushed every visitor's entry
// out of recent, and their later Binding requests went unattributed. A nonce now holds at most
// maxSourcesPerNonce sources.
func TestAttributorCapsSourcesPerNonce(t *testing.T) {
	a := newAttributor(5*time.Second, time.Minute)
	t0 := time.Unix(1000, 0)
	visitor := "192.0.2.1:3478|198.51.100.7:50000"
	a.verified(visitor, visitorIP, "n_visitor", "u", t0)
	for i := range 20000 {
		p := netip.PrefixFrom(netip.AddrFrom16([16]byte{0x20, 0x01, 0x0d, 0xb8, byte(i >> 8), byte(i)}), 64)
		a.verified(fmt.Sprintf("192.0.2.1:3478|[%s]:1", p.Addr()), p, testNonce, "u", t0)
	}
	if n := a.sources[testNonce]; n != maxSourcesPerNonce {
		t.Fatalf("one nonce holds %d sources, want %d", n, maxSourcesPerNonce)
	}
	if out := a.packet(visitor, visitorIP, tx("Binding", ""), t0.Add(time.Second)); len(out) != 1 || out[0].nonce != "n_visitor" {
		t.Fatalf("visitor's later request not attributed: %+v", out)
	}
	// Expired sources free the nonce's slots.
	a.expire(t0.Add(2 * time.Minute))
	if len(a.sources) != 0 {
		t.Fatalf("source counts left after expiry: %v", a.sources)
	}
}
