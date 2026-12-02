package quiccap

import (
	"bytes"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func readHex(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	var sb strings.Builder
	for _, line := range strings.Split(string(b), "\n") {
		if !strings.HasPrefix(line, "#") {
			sb.WriteString(strings.TrimSpace(line))
		}
	}
	out, err := hex.DecodeString(sb.String())
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func unhex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(strings.ReplaceAll(s, " ", ""))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// RFC 9001, Appendix A.1.
func TestInitialKeyScheduleMatchesRFC9001(t *testing.T) {
	dcid := unhex(t, "8394c8f03e515708")
	initial, err := hkdf.Extract(sha256.New, dcid, saltV1)
	if err != nil {
		t.Fatal(err)
	}
	if want := unhex(t, "7db5df06e7a69e432496adedb0085192 3595221596ae2ae9fb8115c1e9ed0a44"); !bytes.Equal(initial, want) {
		t.Fatalf("initial_secret %x", initial)
	}
	client, _ := expandLabel(initial, "client in", 32)
	if want := unhex(t, "c00cf151ca5be075ed0ebfb5c80323c4 2d6b7db67881289af4008f1f6c357aea"); !bytes.Equal(client, want) {
		t.Fatalf("client_initial_secret %x", client)
	}
	for label, want := range map[string]string{
		"quic key": "1f369613dd76d5467730efcbe3b1a22d",
		"quic iv":  "fa044b2f42a3fd3b46fb255c",
		"quic hp":  "9f50449e04a0e810283a1e9933adedd2",
	} {
		w := unhex(t, want)
		got, _ := expandLabel(client, label, len(w))
		if !bytes.Equal(got, w) {
			t.Errorf("%s = %x, want %x", label, got, w)
		}
	}
}

// RFC 9001, Appendix A.2: the protected client Initial decrypts to the published CRYPTO frame
// followed by PADDING.
func TestDecryptRFC9001ClientInitial(t *testing.T) {
	packet := readHex(t, "rfc9001-a2-packet.hex")
	crypto := readHex(t, "rfc9001-a2-crypto-frame.hex")
	if len(packet) != 1200 {
		t.Fatalf("packet is %d bytes", len(packet))
	}
	h, err := parseLongHeader(packet)
	if err != nil {
		t.Fatal(err)
	}
	if h.version != Version1 || h.typ != "initial" || hex.EncodeToString(h.dcid) != "8394c8f03e515708" || len(h.scid) != 0 || h.tokenLen != 0 {
		t.Fatalf("header %+v", h)
	}
	keys, err := newInitialKeys(h.version, h.dcid)
	if err != nil {
		t.Fatal(err)
	}
	orig := bytes.Clone(packet)
	pn, pnLen, payload, err := decryptInitial(bytes.Clone(packet[:h.end]), h, keys)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(packet, orig) {
		t.Fatal("decryptInitial modified the caller's buffer")
	}
	if pn != 2 || pnLen != 4 || len(payload) != 1162 {
		t.Fatalf("pn %d len %d payload %d", pn, pnLen, len(payload))
	}
	if !bytes.Equal(payload[:len(crypto)], crypto) || bytes.ContainsFunc(payload[len(crypto):], func(r rune) bool { return r != 0 }) {
		t.Fatal("payload differs from the RFC's CRYPTO frame and padding")
	}

	frames, chunks, err := parseFrames(payload)
	if err != nil {
		t.Fatal(err)
	}
	if len(frames) != 2 || frames[0].Type != "crypto" || *frames[0].Offset != 0 || frames[0].Length != 241 ||
		frames[1].Type != "padding" || frames[1].Length != 1162-245 {
		t.Fatalf("frames %+v", frames)
	}
	hello, err := parseClientHello(chunks[0].data)
	if err != nil {
		t.Fatal(err)
	}
	if hello.SNI != "example.com" || len(hello.ALPN) != 1 || hello.ALPN[0] != "alpn" || hello.ParamsExt != extQUICTransportParameters {
		t.Fatalf("hello %+v", hello)
	}
	wantIDs := []uint64{4, 5, 7, 8, 1, 9, 15, 6}
	if len(hello.Params) != len(wantIDs) {
		t.Fatalf("params %+v", hello.Params)
	}
	for i, id := range wantIDs {
		if hello.Params[i].ID != id {
			t.Fatalf("param %d is %d, want %d", i, hello.Params[i].ID, id)
		}
	}
	if p := hello.Params[4]; p.Name != "max_idle_timeout" || p.Int == nil || *p.Int != 30000 {
		t.Fatalf("max_idle_timeout %+v", p)
	}
	if p := hello.Params[6]; p.Name != "initial_source_connection_id" || p.Value != "8394c8f03e515708" || p.Int != nil {
		t.Fatalf("initial_source_connection_id %+v", p)
	}
	if p := hello.Params[0]; p.Int == nil || *p.Int != 1<<62-1 {
		t.Fatalf("initial_max_data %+v", p)
	}

	// A wrong key must not decrypt.
	wrong, _ := newInitialKeys(Version1, unhex(t, "0000000000000000"))
	if _, _, _, err := decryptInitial(bytes.Clone(packet[:h.end]), h, wrong); err == nil {
		t.Fatal("decrypted with the wrong keys")
	}
}

func TestTransportParameterGREASEAndMalformedTail(t *testing.T) {
	// id 27 (GREASE, empty), id 0x2ab2 grease_quic_bit (empty), id 1 = 0x10, then a truncated entry.
	b := unhex(t, "1b00 80002ab200 0101 10 05 08 ff")
	params := parseTransportParameters(b)
	if len(params) != 3 || !params[0].GREASE || params[1].Name != "grease_quic_bit" || params[1].GREASE ||
		params[2].Int == nil || *params[2].Int != 16 {
		t.Fatalf("params %+v", params)
	}
}

func TestVersion2PacketTypes(t *testing.T) {
	if packetType(Version2, 0x1) != "initial" || packetType(Version1, 0x0) != "initial" || packetType(Version2, 0x0) != "retry" {
		t.Fatal("packet type mapping")
	}
	if _, err := newInitialKeys(Version2, unhex(t, "8394c8f03e515708")); err != nil {
		t.Fatal(err)
	}
}

func TestParseLongHeaderRejectsGarbage(t *testing.T) {
	for _, b := range [][]byte{nil, {0x40, 1, 2, 3, 4, 5, 6}, unhex(t, "c0000000000800"), unhex(t, "c0ff00001d0800")} {
		if _, err := parseLongHeader(b); err == nil {
			t.Errorf("accepted %x", b)
		}
	}
}
