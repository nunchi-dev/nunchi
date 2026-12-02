package ipintel

import (
	"net/netip"
	"testing"
)

func FuzzParseAddressList(f *testing.F) {
	f.Add([]byte(addressList))
	f.Add([]byte("10.0.0.0/8\n10.0.0.1-10.0.0.0\n::ffff:0:0/96\n2001:db8::/129\n"))
	f.Fuzz(func(t *testing.T, data []byte) {
		set, n, err := parseAddressList(data)
		if err != nil {
			return
		}
		if n == 0 || len(set) == 0 || len(set) > n {
			t.Fatalf("%d entries, %d ranges", n, len(set))
		}
		for i, r := range set {
			if !r.first.IsValid() || r.first.BitLen() != r.last.BitLen() || r.last.Less(r.first) {
				t.Fatalf("bad range %v", r)
			}
			if !set.contains(r.first) || !set.contains(r.last) {
				t.Fatalf("range %v does not contain its ends", r)
			}
			if i > 0 && set[i-1].last.BitLen() == r.first.BitLen() && !set[i-1].last.Less(r.first) {
				t.Fatalf("ranges %v and %v overlap", set[i-1], r)
			}
		}
	})
}

func FuzzParseIP2ASN(f *testing.F) {
	f.Add([]byte(ip2asnTSV))
	f.Add([]byte("3221225984\t3221226239\t64496\tZZ\tX\n1.2.3.4\t1.2.3.0\t1\n"))
	f.Fuzz(func(t *testing.T, data []byte) {
		ranges, _, err := parseIP2ASN(data)
		if err != nil {
			return
		}
		l := &loaded{ranges: ranges}
		for _, r := range ranges {
			if r.asn == 0 || r.last.Less(r.first) {
				t.Fatalf("bad range %+v", r)
			}
			for _, a := range []netip.Addr{r.first, r.last} {
				hit, _ := l.lookupASN(a)
				if hit.ok && !hit.network.Contains(a) {
					t.Fatalf("network %v does not hold %v", hit.network, a)
				}
			}
		}
	})
}

func FuzzParseASNList(f *testing.F) {
	f.Add([]byte("ASN,Entity\n64496,\"Example\"\nAS64497\n"))
	f.Fuzz(func(t *testing.T, data []byte) {
		set, n, err := parseASNList(data)
		if err == nil && (n != len(set) || n == 0) {
			t.Fatalf("%d entries, %d ASNs", n, len(set))
		}
	})
}
