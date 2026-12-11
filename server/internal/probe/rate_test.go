package probe

import (
	"net"
	"net/netip"
	"testing"
	"time"
)

// A network is an IPv4 /24 or an IPv6 /48: a host that changes its address inside one stays the
// same network. Counting /64s would let the holder of a /48 count as 65,536 networks.
func TestSourcePrefix(t *testing.T) {
	for addr, want := range map[string]string{
		"192.0.2.7:1":                 "192.0.2.0/24",
		"[::ffff:192.0.2.7]:1":        "192.0.2.0/24",
		"[2001:db8:1:2:3:4:5:6]:1":    "2001:db8:1::/48",
		"[2001:db8:1:ffff::1]:1":      "2001:db8:1::/48",
		"[2001:db8:2:1:ffff::1]:4433": "2001:db8:2::/48",
	} {
		if got := SourcePrefix(net.UDPAddrFromAddrPort(netip.MustParseAddrPort(addr))); got.String() != want {
			t.Errorf("SourcePrefix(%s) = %s, want %s", addr, got, want)
		}
	}
	zoned := &net.UDPAddr{IP: net.ParseIP("fe80::1"), Zone: "eth0", Port: 1}
	if got := SourcePrefix(zoned); got.String() != "fe80::/48" {
		t.Errorf("SourcePrefix of an address with a zone = %s", got)
	}
	if SourcePrefix(nil).IsValid() {
		t.Error("no address has a network")
	}
}

func TestRateCountsEachNetworkForAMinute(t *testing.T) {
	now := time.Unix(6000, 0)
	r := NewRate(func() time.Time { return now })
	a, b := netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("198.51.100.0/24")
	for i := 1; i <= 3; i++ {
		if n := r.Count(a); n != i {
			t.Fatalf("event %d of a network counts %d", i, n)
		}
	}
	if n := r.Count(b); n != 1 {
		t.Fatalf("another network's first event counts %d", n)
	}
	now = now.Add(59 * time.Second)
	if n := r.Count(a); n != 4 {
		t.Fatalf("within the minute: %d", n)
	}
	now = now.Add(time.Second)
	if n := r.Count(a); n != 1 {
		t.Fatalf("in the next minute: %d", n)
	}
}

// A flood from more networks than the table holds, which forged sources make cheap, does not grow
// it.
func TestRateBoundsItsNetworks(t *testing.T) {
	now := time.Unix(6000, 0)
	r := NewRate(func() time.Time { return now })
	for i := range maxRateNetworks + 1000 {
		r.Count(netip.PrefixFrom(netip.AddrFrom4([4]byte{10, byte(i >> 16), byte(i >> 8), byte(i)}), 32))
	}
	if n := len(r.counts); n != maxRateNetworks {
		t.Fatalf("%d networks, want %d", n, maxRateNetworks)
	}
}

func TestShare(t *testing.T) {
	s := NewShare(2)
	a, b := netip.MustParsePrefix("192.0.2.0/24"), netip.MustParsePrefix("198.51.100.0/24")
	if !s.Take(a) || !s.Take(a) || s.Take(a) || !s.Take(b) {
		t.Fatal("a network holds two places, whatever another holds")
	}
	s.Release(a)
	if !s.Take(a) || s.Take(a) {
		t.Fatal("a place that is released makes room for one")
	}
	s.Release(a)
	s.Release(a)
	s.Release(b)
	if len(s.held) != 0 {
		t.Fatalf("networks without places are remembered: %v", s.held)
	}
}
