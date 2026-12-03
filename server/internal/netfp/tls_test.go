package netfp

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

func parse(t *testing.T, h tlstest.Hello) *tlscap.ClientHello {
	t.Helper()
	ch, err := tlscap.ParseClientHello(h.Message())
	if err != nil {
		t.Fatalf("ParseClientHello: %v", err)
	}
	return ch
}

func mustValue(t *testing.T, r Result) string {
	t.Helper()
	if r.Value == nil {
		t.Fatalf("value is nil (missing %v)", r.Missing)
	}
	return *r.Value
}

// The JA4 specification's example (FoxIO technical_details/JA4.md) lists the cipher suites,
// extensions and signature algorithms of a Chrome ClientHello and its fingerprint.
const ja4SpecExample = "t13d1516h2_8daaf6152771_e5627efa2ab1"

func TestJA4SpecExample(t *testing.T) {
	in := &Inputs{ClientHello: parse(t, tlstest.ChromeLike(0x0a0a, 0x1a1a, nil))}
	r := computeJA4(in)
	if got := mustValue(t, r); got != ja4SpecExample {
		t.Fatalf("JA4 = %s, want %s", got, ja4SpecExample)
	}
	wantRaw := "t13d1516h2_002f,0035,009c,009d,1301,1302,1303,c013,c014,c02b,c02c,c02f,c030,cca8,cca9_" +
		"0005,000a,000b,000d,0012,0015,0017,001b,0023,002b,002d,0033,4469,ff01_0403,0804,0401,0503,0805,0501,0806,0601"
	if got := r.Components["ja4_r"]; got != wantRaw {
		t.Errorf("ja4_r = %v\nwant    %s", got, wantRaw)
	}
	in.QUIC = true
	if got := mustValue(t, computeJA4(in)); got != "q"+ja4SpecExample[1:] {
		t.Errorf("QUIC JA4 = %s", got)
	}
}

// Chrome 110+ shuffles extensions and picks GREASE values per connection: JA4, JA3N and the
// sorted PeetPrint stay stable, JA3 does not.
func TestStabilityUnderShuffleAndGREASE(t *testing.T) {
	a := &Inputs{ClientHello: parse(t, tlstest.ChromeLike(0x0a0a, 0x1a1a, nil))}
	shuffled := []int{5, 3, 14, 0, 9, 1, 12, 7, 2, 11, 13, 6, 4, 10, 8, 15}
	b := &Inputs{ClientHello: parse(t, tlstest.ChromeLike(0xbaba, 0x2a2a, shuffled))}
	for _, stable := range []func(*Inputs) Result{computeJA4, computeJA3N, computePeetPrint} {
		if va, vb := mustValue(t, stable(a)), mustValue(t, stable(b)); va != vb {
			t.Errorf("fingerprint changed under shuffling: %s vs %s", va, vb)
		}
	}
	if mustValue(t, computeJA3(a)) == mustValue(t, computeJA3(b)) {
		t.Errorf("JA3 unexpectedly stable under extension shuffling")
	}
	if got := computeJA4(b).Components["ja4_o"]; got == computeJA4(a).Components["ja4_o"] {
		t.Errorf("ja4_o should follow the wire order, got %v for both", got)
	}
}

func TestJA3(t *testing.T) {
	in := &Inputs{ClientHello: parse(t, tlstest.ChromeLike(0x0a0a, 0x1a1a, nil))}
	want := "771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53," +
		"0-23-65281-10-11-35-16-5-13-18-51-45-43-27-17513-21,29-23-24,0"
	r := computeJA3(in)
	if r.Components["string"] != want {
		t.Fatalf("JA3 string = %v\nwant           %s", r.Components["string"], want)
	}
	if sum := md5.Sum([]byte(want)); mustValue(t, r) != hex.EncodeToString(sum[:]) {
		t.Errorf("JA3 hash = %s", *r.Value)
	}
	wantN := "771,4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53," +
		"0-5-10-11-13-16-18-21-23-27-35-43-45-51-17513-65281,29-23-24,0"
	if got := computeJA3N(in).Components["string"]; got != wantN {
		t.Errorf("JA3N string = %v\nwant            %s", got, wantN)
	}

	// A ClientHello without extensions leaves the last three fields empty.
	bare := &Inputs{ClientHello: parse(t, tlstest.Hello{Version: 0x0301, CipherSuites: []uint16{0x002f, 0x0a0a, 0x0035}, NoExtensions: true})}
	if got := computeJA3(bare).Components["string"]; got != "769,47-53,,," {
		t.Errorf("bare JA3 string = %v", got)
	}
}

func TestPeetPrint(t *testing.T) {
	in := &Inputs{ClientHello: parse(t, tlstest.ChromeLike(0x0a0a, 0x1a1a, nil))}
	want := "GREASE-772-771|2-1.1|GREASE-29-23-24|1027-2052-1025-1283-2053-1281-2054-1537|1|2|" +
		"GREASE-4865-4866-4867-49195-49199-49196-49200-52393-52392-49171-49172-156-157-47-53|" +
		"0-10-11-13-16-17513-18-21-23-27-35-43-45-5-51-65281-GREASE-GREASE"
	r := computePeetPrint(in)
	if r.Components["string"] != want {
		t.Fatalf("PeetPrint = %v\nwant        %s", r.Components["string"], want)
	}
	if sum := md5.Sum([]byte(want)); mustValue(t, r) != hex.EncodeToString(sum[:]) {
		t.Errorf("PeetPrint hash = %s", *r.Value)
	}
	// Unknown ALPN values are dropped and the PSK mode defaults to 0.
	other := &Inputs{ClientHello: parse(t, tlstest.Hello{Version: 0x0303, CipherSuites: []uint16{0x1301},
		Extensions: []tlstest.Ext{tlstest.ALPN("h3", "HTTP/1.1"), tlstest.Versions(0x0304)}})}
	if got := computePeetPrint(other).Components["string"]; got != "772|1.1|||0||4865|16-43" {
		t.Errorf("PeetPrint = %v", got)
	}
}

func TestJA4ALPN(t *testing.T) {
	cases := []struct {
		alpn []string
		want string
	}{
		{nil, "00"},
		{[]string{""}, "00"},
		{[]string{"h2", "http/1.1"}, "h2"},
		{[]string{"http/1.1"}, "h1"},
		{[]string{"h"}, "hh"},
		{[]string{"\xab"}, "ab"},
		{[]string{"\x20"}, "20"},
		{[]string{"\xab\xcd"}, "ad"},
		{[]string{"\x20\x61"}, "21"},
		{[]string{"\x30\xab"}, "3b"},
		{[]string{"\x61\x20"}, "60"},
		{[]string{"\x30\x31\xab\xcd"}, "3d"},
		{[]string{"\x30\xab\xcd\x31"}, "01"},
	}
	for _, tc := range cases {
		if got := ja4ALPN(tc.alpn); got != tc.want {
			t.Errorf("ja4ALPN(%q) = %q, want %q", tc.alpn, got, tc.want)
		}
	}
}

func sha12(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:12]
}

func TestJA4EdgeCases(t *testing.T) {
	// No supported_versions, no ALPN, no signature algorithms.
	plain := parse(t, tlstest.Hello{Version: 0x0303, CipherSuites: []uint16{0x002f},
		Extensions: []tlstest.Ext{tlstest.SNI("a.example"), tlstest.Groups(0x0017)}})
	want := "t12d010200_" + sha12("002f") + "_" + sha12("000a")
	if got := mustValue(t, computeJA4(&Inputs{ClientHello: plain})); got != want {
		t.Errorf("JA4 = %s, want %s", got, want)
	}
	// No extensions at all.
	bare := parse(t, tlstest.Hello{Version: 0x0300, CipherSuites: []uint16{0x0035, 0x002f}, NoExtensions: true})
	want = "ts3i020000_" + sha12("002f,0035") + "_000000000000"
	if got := mustValue(t, computeJA4(&Inputs{ClientHello: bare})); got != want {
		t.Errorf("JA4 = %s, want %s", got, want)
	}
	// Counts are capped at 99; unknown versions print 00; SNI and ALPN alone hash to zeros.
	many := make([]uint16, 120)
	for i := range many {
		many[i] = uint16(0x0100 + i)
	}
	big := parse(t, tlstest.Hello{Version: 0x0305, CipherSuites: many,
		Extensions: []tlstest.Ext{tlstest.SNI("x"), tlstest.ALPN("h2")}})
	got := mustValue(t, computeJA4(&Inputs{ClientHello: big}))
	if !strings.HasPrefix(got, "t00d9902h2_") || !strings.HasSuffix(got, "_000000000000") {
		t.Errorf("JA4 = %s", got)
	}
}

func TestMissingInputs(t *testing.T) {
	results := ComputeAll(&Inputs{})
	for _, id := range []string{"ja3", "ja3n", "ja4", "peetprint"} {
		r, ok := results[id]
		if !ok {
			t.Fatalf("%s missing from ComputeAll", id)
		}
		if r.Value != nil || len(r.Missing) != 1 || r.Missing[0] != SignalTLSClientHello {
			t.Errorf("%s = %+v, want a nil value and net.tls.clienthello missing", id, r)
		}
	}
	for _, id := range []string{"ja4h", "ja4t", "ja4l"} {
		if _, ok := results[id]; ok {
			t.Errorf("%s is computed although its licence review is pending", id)
		}
		a, ok := Lookup(id)
		if !ok || a.Enabled || a.SpecLicense != "FoxIO-1.1" {
			t.Errorf("%s registration = %+v", id, a)
		}
	}
	algos := Algorithms()
	if algos["ja4"] != "ja4-v1" || algos["ja4h"] != "" {
		t.Errorf("algorithms = %v", algos)
	}
	// The captures keep no cookie values, so only JA4H's sections a to c are computed from them,
	// exactly as JA4H computes them: grade A, with an id of their own (contracts-bundle-r3-1).
	if a, _ := Lookup("ja4h"); a.Algo != "ja4h-abc-v1" || a.Fidelity != "A" {
		t.Errorf("ja4h registration = %+v, want ja4h-abc-v1 at grade A", a)
	}
}
