package probe

import (
	"fmt"
	"net"
	"net/netip"
	"slices"
	"testing"
)

func keys(b *Bounded[string, string, int]) []string {
	var out []string
	b.Range(func(k string, _ int) bool { out = append(out, k); return true })
	return out
}

func TestBoundedEvictsOldestInsteadOfRefusing(t *testing.T) {
	b := NewBounded[string, string, int](3, 0)
	for i, k := range []string{"a", "b", "c"} {
		if ev := b.Add(k, "g"+k, i); len(ev) != 0 {
			t.Fatalf("evicted %v before full", ev)
		}
	}
	// A full map takes the new key and drops the oldest one.
	if ev := b.Add("d", "gd", 3); !slices.Equal(ev, []int{0}) {
		t.Fatalf("evicted %v, want [0]", ev)
	}
	if got := keys(b); !slices.Equal(got, []string{"b", "c", "d"}) {
		t.Fatalf("keys %v", got)
	}
	// Updating an existing key keeps its age.
	if ev := b.Add("b", "gb", 10); len(ev) != 0 {
		t.Fatalf("update evicted %v", ev)
	}
	if v, _ := b.Get("b"); v != 10 || !slices.Equal(keys(b), []string{"b", "c", "d"}) {
		t.Fatalf("after update: %d %v", v, keys(b))
	}
	if v, ok := b.Delete("c"); !ok || v != 2 || b.Len() != 2 {
		t.Fatalf("delete: %d %v len %d", v, ok, b.Len())
	}
	if _, ok := b.Get("c"); ok {
		t.Fatal("deleted key still there")
	}
}

func TestBoundedLimitsEachGroup(t *testing.T) {
	b := NewBounded[string, string, int](100, 2)
	b.Add("legit", "client", 0)
	// One noisy group only ever replaces its own entries.
	for i := range 50 {
		b.Add(fmt.Sprintf("junk%02d", i), "flood", i+1)
	}
	if b.Len() != 3 {
		t.Fatalf("len %d, want 3", b.Len())
	}
	if _, ok := b.Get("legit"); !ok {
		t.Fatal("another group's entry was evicted")
	}
	if got := keys(b); !slices.Equal(got, []string{"legit", "junk48", "junk49"}) {
		t.Fatalf("keys %v", got)
	}
}

func TestBoundedRangeMayDeleteCurrent(t *testing.T) {
	b := NewBounded[string, string, int](0, 0)
	for i, k := range []string{"a", "b", "c", "d"} {
		b.Add(k, "g", i)
	}
	b.Range(func(k string, v int) bool {
		if v%2 == 0 {
			b.Delete(k)
		}
		return true
	})
	if got := keys(b); !slices.Equal(got, []string{"b", "d"}) {
		t.Fatalf("keys %v", got)
	}
}

func TestSourceIP(t *testing.T) {
	for _, tc := range []struct {
		addr net.Addr
		want string
	}{
		{&net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 5}, "198.51.100.7"},
		{&net.UDPAddr{IP: net.ParseIP("::ffff:198.51.100.7"), Port: 5}, "198.51.100.7"},
		{&net.TCPAddr{IP: net.ParseIP("2001:db8::1"), Port: 5}, "2001:db8::1"},
		{nil, "invalid IP"},
	} {
		if got := SourceIP(tc.addr); got.String() != tc.want {
			t.Errorf("SourceIP(%v) = %s, want %s", tc.addr, got, tc.want)
		}
	}
	if (netip.Addr{}).String() != "invalid IP" {
		t.Fatal("zero Addr formatting changed")
	}
}
