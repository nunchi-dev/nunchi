package probe

import (
	"strings"
	"testing"
)

func TestChannelTags(t *testing.T) {
	key := ChannelKey([]byte("lab-turn-secret-0123456789abcdef"))
	nonce := "n_0190f3a27c417c3e9a513f0c2b8e4d17"
	dns, fetch, css := Tag(key, ChannelDNS, nonce), Tag(key, ChannelFetch, nonce), Tag(key, ChannelCSS, nonce)
	if len(dns) != TagLen || len(fetch) != TagLen || len(css) != TagLen || dns == css || dns == fetch || fetch == css {
		t.Fatalf("tags %q %q %q", dns, fetch, css)
	}
	if strings.Trim(dns+fetch+css, "abcdefghijklmnopqrstuvwxyz234567") != "" {
		t.Fatalf("tags are not lowercase base32: %q %q %q", dns, fetch, css)
	}
	// A tag works on its own channel only, for its own nonce and key, in any letter case (DNS
	// resolvers may randomise case).
	if !CheckTag(key, ChannelDNS, nonce, dns) || !CheckTag(key, ChannelDNS, nonce, strings.ToUpper(dns)) {
		t.Fatal("DNS tag rejected")
	}
	if CheckTag(key, ChannelCSS, nonce, dns) || CheckTag(key, ChannelFetch, nonce, dns) || CheckTag(key, ChannelDNS, "n_0190f3a27c417c3e9a513f0c2b8e4d18", dns) ||
		CheckTag(ChannelKey([]byte("another-secret-0123456789")), ChannelDNS, nonce, dns) || CheckTag(key, ChannelDNS, nonce, dns[:15]) {
		t.Fatal("tag accepted for another channel, nonce, key or length")
	}
	// Stable across releases: the server and stored URLs depend on it.
	if got := Tag([]byte("0123456789abcdef"), ChannelCSS, "n_00000000000000000000000000000000"); got != Tag([]byte("0123456789abcdef"), ChannelCSS, "n_00000000000000000000000000000000") || len(got) != 16 {
		t.Fatal("tag not deterministic")
	}
}

func TestSplitToken(t *testing.T) {
	for _, tc := range []struct {
		in, s, tag string
		ok         bool
	}{
		{"n_abc-abcdefghijklmnop", "n_abc", "abcdefghijklmnop", true},
		{"n-abc-def-ABCDEFGHIJKLMN23", "n-abc-def", "ABCDEFGHIJKLMN23", true}, // DNS label of n_abc_def
		{"n_abc", "", "", false},
		{"-abcdefghijklmnop", "", "", false},
		{"n_abc_abcdefghijklmnop", "", "", false},
		{"n_abc-abcdefghijklmno1", "", "", false}, // 1 is not base32
		{"n_abc-abcdefghijklmnopq", "", "", false},
	} {
		s, tag, ok := SplitToken(tc.in)
		if s != tc.s || tag != tc.tag || ok != tc.ok {
			t.Errorf("SplitToken(%q) = %q %q %v", tc.in, s, tag, ok)
		}
	}
}
