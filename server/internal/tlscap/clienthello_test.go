package tlscap_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

func TestIsGREASE(t *testing.T) {
	for v := 0; v <= 0xffff; v++ {
		want := v&0x0f0f == 0x0a0a && v>>8 == v&0xff
		if got := tlscap.IsGREASE(uint16(v)); got != want {
			t.Fatalf("IsGREASE(%#04x) = %v", v, got)
		}
	}
	for _, v := range []uint16{0x0a0a, 0x1a1a, 0x7a7a, 0xfafa} {
		if !tlscap.IsGREASE(v) {
			t.Errorf("IsGREASE(%#04x) = false", v)
		}
	}
	for _, v := range []uint16{0x0a1a, 0x1301, 0x0000, 0xff01} {
		if tlscap.IsGREASE(v) {
			t.Errorf("IsGREASE(%#04x) = true", v)
		}
	}
}

func TestParseClientHelloChromeLike(t *testing.T) {
	ch, err := tlscap.ParseClientHello(chromeMessage())
	if err != nil {
		t.Fatalf("ParseClientHello: %v", err)
	}
	if ch.Version != 0x0303 || len(ch.Random) != 32 || len(ch.SessionID) != 32 {
		t.Errorf("fixed fields: version %#x random %d session %d", ch.Version, len(ch.Random), len(ch.SessionID))
	}
	if want := append([]uint16{0x0a0a}, tlstest.JA4SpecCiphers...); !slices.Equal(ch.CipherSuites, want) {
		t.Errorf("cipher suites = %x", ch.CipherSuites)
	}
	wantExt := []uint16{
		0x0a0a, 0x0000, 0x0017, 0xff01, 0x000a, 0x000b, 0x0023, 0x0010, 0x0005, 0x000d, 0x0012,
		0x0033, 0x002d, 0x002b, 0x001b, 0x4469, 0x1a1a, 0x0015,
	}
	if got := ch.ExtensionTypes(); !slices.Equal(got, wantExt) {
		t.Errorf("extensions = %x\nwant %x", got, wantExt)
	}
	if ch.ServerName != "lab.example" {
		t.Errorf("server name = %q", ch.ServerName)
	}
	if !slices.Equal(ch.SupportedGroups, []uint16{0x0a0a, 0x001d, 0x0017, 0x0018}) {
		t.Errorf("groups = %x", ch.SupportedGroups)
	}
	if !slices.Equal(ch.ALPN, []string{"h2", "http/1.1"}) {
		t.Errorf("alpn = %q", ch.ALPN)
	}
	if !slices.Equal(ch.SupportedVersions, []uint16{0x0a0a, 0x0304, 0x0303}) {
		t.Errorf("versions = %x", ch.SupportedVersions)
	}
	if !slices.Equal(ch.SignatureAlgorithms, tlstest.JA4SpecSigAlgs) {
		t.Errorf("sigalgs = %x", ch.SignatureAlgorithms)
	}
	if len(ch.KeyShares) != 2 || ch.KeyShares[1] != (tlscap.KeyShare{Group: 0x001d, Length: 32}) {
		t.Errorf("key shares = %+v", ch.KeyShares)
	}
	if !slices.Equal(ch.PSKKeyExchangeModes, []uint8{1}) || !slices.Equal(ch.CompressCertificate, []uint16{2}) {
		t.Errorf("psk modes %v, cert compression %v", ch.PSKKeyExchangeModes, ch.CompressCertificate)
	}
	if !slices.Equal(ch.ApplicationSettings, []string{"h2"}) {
		t.Errorf("alps = %q", ch.ApplicationSettings)
	}
	if ch.PaddingLength == nil || *ch.PaddingLength != 201 {
		t.Errorf("padding = %v", ch.PaddingLength)
	}
	if len(ch.Malformed) != 0 || ch.TrailingData != 0 {
		t.Errorf("malformed %x, trailing %d", ch.Malformed, ch.TrailingData)
	}
}

func TestParseClientHelloResumptionAndECH(t *testing.T) {
	psk := []byte{
		0x00, 0x0a, // identities length 10
		0x00, 0x04, 'a', 'b', 'c', 'd', 0x00, 0x00, 0x30, 0x39, // identity of 4 bytes, age 12345
		0x00, 0x21, 0x20, // binders length 33, one binder of 32 bytes
	}
	psk = append(psk, make([]byte, 32)...)
	ech := []byte{0x00, 0x00, 0x01, 0x00, 0x01, 0x07, 0x00, 0x02, 0xaa, 0xbb, 0x00, 0x03, 1, 2, 3}
	h := tlstest.Hello{
		Version:      0x0303,
		CipherSuites: []uint16{0x1301},
		Extensions: []tlstest.Ext{
			tlstest.Raw(0x0023, make([]byte, 192)...),
			tlstest.Raw(0xfe0d, ech...),
			tlstest.Raw(0x001c, 0x40, 0x01),
			tlstest.Empty(0x002a),
			tlstest.Raw(0x0029, psk...),
		},
	}
	ch, err := tlscap.ParseClientHello(h.Message())
	if err != nil {
		t.Fatalf("ParseClientHello: %v", err)
	}
	if ch.SessionTicketLength != 192 {
		t.Errorf("session ticket length = %d", ch.SessionTicketLength)
	}
	if len(ch.PSKIdentities) != 1 || ch.PSKIdentities[0] != (tlscap.PSKIdentity{Length: 4, ObfuscatedTicketAge: 12345}) || ch.PSKBinders != 1 {
		t.Errorf("psk = %+v binders %d", ch.PSKIdentities, ch.PSKBinders)
	}
	if ch.ECH == nil || *ch.ECH != (tlscap.ECH{Type: 0, KDF: 1, AEAD: 1, ConfigID: 7, EncLength: 2, PayloadLength: 3}) {
		t.Errorf("ech = %+v", ch.ECH)
	}
	if ch.RecordSizeLimit != 0x4001 {
		t.Errorf("record size limit = %#x", ch.RecordSizeLimit)
	}
	raw := ch.Raw(0x0301)
	if !raw.EarlyData || raw.RecordSizeLimit == nil || *raw.RecordSizeLimit != 0x4001 || raw.SNIPresent {
		t.Errorf("raw view = %+v", raw)
	}
}

func TestParseClientHelloKeepsMalformedExtensions(t *testing.T) {
	h := tlstest.Hello{
		Version:      0x0303,
		CipherSuites: []uint16{0x1301},
		Extensions: []tlstest.Ext{
			tlstest.Raw(0x0010, 0x00, 0x05, 0x02, 'h', '2'), // ALPN list length 5 but 3 bytes follow
			tlstest.Groups(0x001d),
			tlstest.Groups(0x0017), // duplicate: kept in the list, not decoded
		},
	}
	ch, err := tlscap.ParseClientHello(h.Message())
	if err != nil {
		t.Fatalf("ParseClientHello: %v", err)
	}
	if !slices.Equal(ch.Malformed, []uint16{0x0010}) || ch.ALPN != nil {
		t.Errorf("malformed = %x, alpn = %q", ch.Malformed, ch.ALPN)
	}
	if !slices.Equal(ch.ExtensionTypes(), []uint16{0x0010, 0x000a, 0x000a}) || !slices.Equal(ch.SupportedGroups, []uint16{0x001d}) {
		t.Errorf("extensions %x groups %x", ch.ExtensionTypes(), ch.SupportedGroups)
	}
}

func TestParseClientHelloWithoutExtensions(t *testing.T) {
	h := tlstest.Hello{Version: 0x0301, CipherSuites: []uint16{0x002f, 0x0035}, NoExtensions: true}
	ch, err := tlscap.ParseClientHello(h.Message())
	if err != nil {
		t.Fatalf("ParseClientHello: %v", err)
	}
	if ch.HasExtensions || ch.Extensions != nil {
		t.Errorf("extensions block reported for a hello without one")
	}
	raw, err := json.Marshal(ch.Raw(0x0301))
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"extensions", "supportedGroups", "alpn", "ecPointFormats", "keyShareGroups"} {
		if v, ok := decoded[key].([]any); !ok || len(v) != 0 {
			t.Errorf("%s = %v, want an empty array", key, decoded[key])
		}
	}
	if decoded["paddingLength"] != nil {
		t.Errorf("paddingLength = %v, want null", decoded["paddingLength"])
	}
}

// TLS caps legacy_session_id at 32 bytes, but crypto/tls reads up to 255 and echoes them, so a
// longer one is decoded and flagged rather than refused.
func TestParseClientHelloLongSessionID(t *testing.T) {
	sessionID := bytes.Repeat([]byte{7}, 40)
	h := tlstest.Hello{
		Version:      0x0303,
		SessionID:    sessionID,
		CipherSuites: []uint16{0x1301},
		Extensions:   []tlstest.Ext{tlstest.SNI("lab.example"), tlstest.Versions(0x0304)},
	}
	ch, err := tlscap.ParseClientHello(h.Message())
	if err != nil {
		t.Fatalf("ParseClientHello: %v", err)
	}
	if !bytes.Equal(ch.SessionID, sessionID) || !ch.SessionIDTooLong {
		t.Errorf("session id %d bytes, too long %v", len(ch.SessionID), ch.SessionIDTooLong)
	}
	if !slices.Equal(ch.CipherSuites, []uint16{0x1301}) || ch.ServerName != "lab.example" || !slices.Equal(ch.SupportedVersions, []uint16{0x0304}) {
		t.Errorf("fields after the session id: suites %x, sni %q, versions %x", ch.CipherSuites, ch.ServerName, ch.SupportedVersions)
	}
	raw, err := json.Marshal(ch.Raw(0x0301))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(raw, []byte(`"sessionIdLength":40,`)) || !bytes.HasSuffix(raw, []byte(`"sessionIdTooLong":true}`)) {
		t.Errorf("raw view = %s", raw)
	}

	h.SessionID = make([]byte, 255) // the most that the length byte can express
	if ch, err := tlscap.ParseClientHello(h.Message()); err != nil || len(ch.SessionID) != 255 || !ch.SessionIDTooLong {
		t.Errorf("255-byte session id: %v", err)
	}

	// A 32-byte session id is well formed, and the raw view does not mention the marker at all.
	ch, err = tlscap.ParseClientHello(chromeMessage())
	if err != nil || ch.SessionIDTooLong {
		t.Fatalf("Chrome-like hello: too long %v, error %v", ch != nil && ch.SessionIDTooLong, err)
	}
	if raw, _ := json.Marshal(ch.Raw(0x0301)); bytes.Contains(raw, []byte("sessionIdTooLong")) {
		t.Errorf("raw view of a well-formed hello mentions sessionIdTooLong: %s", raw)
	}
}

func TestParseClientHelloRejectsBadFraming(t *testing.T) {
	good := chromeMessage()
	oddBody := append([]byte{0x03, 0x03}, make([]byte, 32)...)    // version, random
	oddBody = append(oddBody, 0x00, 0x00, 0x01, 0x13, 0x01, 0x00) // no session id, 1-byte cipher list, compression
	odd := append([]byte{1, 0, 0, byte(len(oddBody))}, oddBody...)
	cases := map[string][]byte{
		"not a client hello": append([]byte{2}, good[1:]...),
		"length mismatch":    append(append([]byte(nil), good...), 0),
		"odd cipher list":    odd,
		"short":              {1, 0, 0},
	}
	bad := tlstest.Hello{Version: 0x0303, CipherSuites: []uint16{0x1301}, Extensions: []tlstest.Ext{tlstest.Empty(0x0017)}}.Message()
	bad[len(bad)-1] = 0x05 // extension claims 5 bytes of data that are not there
	cases["extension overruns block"] = bad
	for name, msg := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := tlscap.ParseClientHello(msg); err == nil {
				t.Fatalf("ParseClientHello accepted malformed input")
			} else if !errors.Is(err, tlscap.ErrMalformed) && !errors.Is(err, tlscap.ErrNotClientHello) {
				t.Errorf("unexpected error type: %v", err)
			}
		})
	}
}
