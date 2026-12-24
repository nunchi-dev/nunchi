package quiccap

import (
	"bytes"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// settingsOf returns the settings capture of a connection, if there is one.
func settingsOf(t *testing.T, r *running) (H3Settings, []byte, bool) {
	t.Helper()
	for _, c := range r.rec.Conns() {
		for _, capture := range c.Captures {
			if capture.Kind != store.CaptureHTTP3Settings {
				continue
			}
			var m H3Settings
			if err := json.Unmarshal(capture.Meta, &m); err != nil {
				t.Fatal(err)
			}
			if capture.MediaType != SettingsMediaType {
				t.Errorf("media type %q", capture.MediaType)
			}
			return m, capture.Content, true
		}
	}
	return H3Settings{}, nil, false
}

// A client's SETTINGS are recorded in wire order, with the values and the settings that quic-go's
// map loses: MAX_FIELD_SECTION_SIZE, and a GREASE setting.
func TestSettingsInWireOrder(t *testing.T) {
	r := run(t, Config{Instance: "h3"}, ok)
	const grease = 0x1f*3 + 0x21
	tr := &http3.Transport{
		TLSClientConfig:        &tls.Config{RootCAs: r.pool, ServerName: "localhost"},
		MaxResponseHeaderBytes: 12345, EnableDatagrams: true,
		AdditionalSettings: map[uint64]uint64{grease: 7},
	}
	t.Cleanup(func() { tr.Close() })
	resp, err := (&http.Client{Transport: tr}).Get("https://" + r.addr + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	var m H3Settings
	var content []byte
	eventually(t, "the settings are recorded", func() bool {
		var found bool
		m, content, found = settingsOf(t, r)
		return found
	})
	want := []Setting{
		{ID: "0x6", Value: "12345", Name: "SETTINGS_MAX_FIELD_SECTION_SIZE"},
		{ID: "0x33", Value: "1", Name: "SETTINGS_H3_DATAGRAM"},
		{ID: "0x7e", Value: "7", GREASE: true},
	}
	if m.Instance != "h3" || m.StreamID%4 != 2 || m.FrameType != "0x4" || !m.Complete || !slices.Equal(m.Settings, want) {
		t.Errorf("meta %+v", m)
	}
	// The content is the stream type and the frame as they came: 0x00, then 0x04, the length and the
	// settings.
	wire := []byte{0x00, 0x04, 0x08, 0x06, 0x70, 0x39, 0x33, 0x01, 0x40, 0x7e, 0x07}
	if !bytes.Equal(content, wire) || m.Length != "8" {
		t.Errorf("content %x, want %x", content, wire)
	}
	// No watch, random or secret stays behind.
	r.s.mu.Lock()
	watches, randoms := r.s.watches.Len(), len(r.s.randoms)
	r.s.mu.Unlock()
	if watches != 0 || randoms != 0 || r.s.watching.Load() != 0 {
		t.Errorf("%d watches, %d randoms left", watches, randoms)
	}
}

// A connection that is not recorded has no settings recorded either, and leaves no watch.
func TestSettingsOfUnrecordedConnections(t *testing.T) {
	r := run(t, Config{Unrecorded: func(string) bool { return true }}, ok)
	for range 3 {
		resp, err := r.client(t).Get("https://" + r.addr + "/")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
	}
	eventually(t, "the watches end", func() bool {
		r.s.mu.Lock()
		defer r.s.mu.Unlock()
		return r.s.watches.Len() == 0 && len(r.s.randoms) == 0
	})
	if conns := r.rec.Conns(); len(conns) != 0 {
		t.Errorf("recorded %+v", conns)
	}
}

func TestParseSettings(t *testing.T) {
	// 0x06 = 16384, 0x01 = 0, a GREASE id (0x21) with a four-byte value, an unknown one.
	p := []byte{0x06, 0x80, 0x00, 0x40, 0x00, 0x01, 0x00, 0x21, 0x80, 0x01, 0x00, 0x00, 0x40, 0x99, 0x05}
	got, omitted, whole := parseSettings(p)
	want := []Setting{
		{ID: "0x6", Value: "16384", Name: "SETTINGS_MAX_FIELD_SECTION_SIZE"},
		{ID: "0x1", Value: "0", Name: "SETTINGS_QPACK_MAX_TABLE_CAPACITY"},
		{ID: "0x21", Value: "65536", GREASE: true},
		{ID: "0x99", Value: "5"},
	}
	if !slices.Equal(got, want) || omitted != 0 || !whole {
		t.Errorf("settings %+v, %d omitted, whole %v", got, omitted, whole)
	}
	if got, _, whole := parseSettings(p[:len(p)-1]); whole || len(got) != 3 {
		t.Errorf("cut: %+v, whole %v", got, whole)
	}
	var many []byte
	for i := range maxSettings + 5 {
		many = append(many, 0x40|byte(i>>8), byte(i), 0x00)
	}
	if got, omitted, whole := parseSettings(many); len(got) != maxSettings || omitted != 5 || !whole {
		t.Errorf("%d settings, %d omitted", len(got), omitted)
	}
}

func TestControlStream(t *testing.T) {
	stream := func(parts ...[]byte) *uniStream {
		u := &uniStream{b: make([]byte, maxControlPrefix), came: make([]byte, maxControlPrefix/8)}
		off := 0
		for _, p := range parts {
			u.add(uint64(off), p)
			off += len(p)
		}
		return u
	}
	frame := []byte{0x00, 0x04, 0x03, 0x06, 0x40, 0x64}
	// Whole, in pieces out of order.
	u := stream()
	u.add(3, frame[3:])
	if c, done := u.control("i", 2); done || c != nil {
		t.Errorf("a stream without its start is done: %v", c)
	}
	u.add(0, frame[:3])
	c, done := u.control("i", 2)
	if !done || c == nil || !c.meta.Complete || !bytes.Equal(c.content, frame) || len(c.meta.Settings) != 1 || c.meta.Settings[0].Value != "100" {
		t.Errorf("whole: %v %+v", done, c)
	}
	// More after the frame is not kept.
	if c, _ := stream(frame, []byte{0x07, 0x01, 0x00}).control("i", 2); c == nil || !bytes.Equal(c.content, frame) {
		t.Errorf("with a frame after it: %+v", c)
	}
	// Half of it: wait for the rest.
	if c, done := stream(frame[:4]).control("i", 2); done || c != nil {
		t.Errorf("half: %v %+v", done, c)
	}
	// A QPACK stream, or a GREASE one, is not the control stream.
	if c, done := stream([]byte{0x02}).control("i", 6); !done || c != nil {
		t.Errorf("QPACK encoder stream: %v %+v", done, c)
	}
	// Another frame first: no settings.
	if c, done := stream([]byte{0x00, 0x07, 0x01, 0x00}).control("i", 2); !done || c == nil || c.meta.FrameType != "0x7" || c.meta.Complete != true || len(c.meta.Settings) != 0 {
		t.Errorf("GOAWAY first: %v %+v", done, c)
	}
	// A byte that came twice with two values: what came, not complete.
	u = stream(frame)
	u.add(4, []byte{0x41})
	if c, done := u.control("i", 2); !done || c == nil || c.meta.Complete {
		t.Errorf("conflict: %v %+v", done, c)
	}
	// A frame longer than what is read: what came, not complete.
	long := append([]byte{0x00, 0x04, 0x48, 0x00}, bytes.Repeat([]byte{0x06, 0x00}, maxControlPrefix)...)
	if c, done := stream(long[:maxControlPrefix]).control("i", 2); !done || c == nil || c.meta.Complete || len(c.content) != maxControlPrefix || c.meta.Length != "2048" {
		t.Errorf("long: %v %+v", done, c)
	}
}

func TestDecodePacketNumber(t *testing.T) {
	// RFC 9000, appendix A.3.
	if got := decodePacketNumber(0xa82f30ea, 0x9b32, 2); got != 0xa82f9b32 {
		t.Errorf("got %#x", got)
	}
	for _, c := range []struct {
		largest   int64
		truncated uint64
		pnLen     int
		want      uint64
	}{
		{-1, 0, 1, 0}, {-1, 3, 4, 3}, {255, 0x01, 1, 0x101}, {0x1ff, 0xfe, 1, 0x1fe},
	} {
		if got := decodePacketNumber(c.largest, c.truncated, c.pnLen); got != c.want {
			t.Errorf("%+v: got %#x", c, got)
		}
	}
}

// sealShort makes a client 1-RTT packet as a client would, with the packet number pn written in
// pnLen bytes.
func sealShort(t *testing.T, k *shortKeys, dcid []byte, pn uint64, pnLen int, payload []byte) []byte {
	t.Helper()
	hdr := append([]byte{0x40 | byte(pnLen-1)}, dcid...)
	for i := pnLen - 1; i >= 0; i-- {
		hdr = append(hdr, byte(pn>>(8*i)))
	}
	nonce := make([]byte, len(k.iv))
	copy(nonce, k.iv)
	for i := range 8 {
		nonce[len(nonce)-1-i] ^= byte(pn >> (8 * i))
	}
	pkt := k.aead.Seal(slices.Clone(hdr), nonce, payload, hdr)
	pnOffset := 1 + len(dcid)
	mask := k.mask(pkt[pnOffset+4 : pnOffset+20])
	pkt[0] ^= mask[0] & 0x1f
	for i := range pnLen {
		pkt[pnOffset+i] ^= mask[1+i]
	}
	return pkt
}

func TestShortPacketsOpen(t *testing.T) {
	payload := append([]byte{0x01, 0x0a, 0x02, 0x03, 0x00, 0x04, 0x03, 0x06, 0x40, 0x64}, make([]byte, 20)...)
	for _, suite := range []uint16{tls.TLS_AES_128_GCM_SHA256, tls.TLS_AES_256_GCM_SHA384, tls.TLS_CHACHA20_POLY1305_SHA256} {
		for _, version := range []uint32{Version1, Version2} {
			secret := make([]byte, 32)
			if suite == tls.TLS_AES_256_GCM_SHA384 {
				secret = make([]byte, 48)
			}
			rand.Read(secret)
			k, err := newShortKeys(version, suite, secret)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Contains(suitesFor(secret), suite) {
				t.Errorf("%#x: not among the suites of its secret", suite)
			}
			dcid := []byte{1, 2, 3, 4}
			pkt := sealShort(t, k, dcid, 300, 2, payload)
			pn, got, err := decryptShort(slices.Clone(pkt), len(dcid), 290, k)
			if err != nil || pn != 300 || !bytes.Equal(got, payload) {
				t.Errorf("%#x v%#x: pn %d, %x, %v", suite, version, pn, got, err)
			}
			// Another suite's keys of the same secret do not open it.
			for _, other := range suitesFor(secret) {
				if other == suite {
					continue
				}
				ok, _ := newShortKeys(version, other, secret)
				if _, _, err := decryptShort(slices.Clone(pkt), len(dcid), 290, ok); err == nil {
					t.Errorf("%#x opens with %#x", suite, other)
				}
			}
			// A flipped bit does not open.
			bad := slices.Clone(pkt)
			bad[len(bad)-1] ^= 1
			if _, _, err := decryptShort(bad, len(dcid), 290, k); err == nil {
				t.Error("a changed packet opens")
			}
		}
	}
}

func TestStreamFrames(t *testing.T) {
	var p []byte
	p = append(p, 0x00, 0x00)                               // PADDING
	p = append(p, 0x01)                                     // PING
	p = append(p, 0x02, 0x05, 0x00, 0x01, 0x00, 0x00, 0x01) // ACK with one range
	p = append(p, 0x04, 0x01, 0x00, 0x00)                   // RESET_STREAM
	p = append(p, 0x05, 0x01, 0x00)                         // STOP_SENDING
	p = append(p, 0x06, 0x00, 0x02, 0xaa, 0xbb)             // CRYPTO
	p = append(p, 0x10, 0x40, 0x10)                         // MAX_DATA
	p = append(p, 0x11, 0x00, 0x10)                         // MAX_STREAM_DATA
	p = append(p, 0x18, 0x01, 0x00, 0x04, 1, 2, 3, 4)       // NEW_CONNECTION_ID
	p = append(p, bytes.Repeat([]byte{0xee}, 16)...)
	p = append(p, 0x19, 0x00)                         // RETIRE_CONNECTION_ID
	p = append(p, 0x1a, 1, 2, 3, 4, 5, 6, 7, 8)       // PATH_CHALLENGE
	p = append(p, 0x40, 0xaf, 0, 1, 2, 3)             // ACK_FREQUENCY, a two-byte type
	p = append(p, 0x0e, 0x02, 0x03, 0x02, 0x00, 0x04) // STREAM 2 at 3, two bytes
	p = append(p, 0x31, 0x01, 0x99)                   // DATAGRAM with a length
	p = append(p, 0x08, 0x06, 0x02, 0x03)             // STREAM 6 at 0 to the end
	var got []string
	err := eachStreamFrame(p, func(f streamFrame) {
		got = append(got, hex.EncodeToString([]byte{byte(f.id), byte(f.offset)})+":"+hex.EncodeToString(f.data))
	})
	if err != nil || !slices.Equal(got, []string{"0203:0004", "0600:0203"}) {
		t.Errorf("frames %v, %v", got, err)
	}
	if err := eachStreamFrame([]byte{0x2f, 0x00}, func(streamFrame) {}); err == nil {
		t.Error("an unknown frame passes")
	}
	// A run of PADDING is one frame, however long (review round 1 of #128): the STREAM frame after
	// 1,000 bytes of it is read.
	padded := append(make([]byte, 1000), 0x08, 0x02, 0x00, 0x04)
	got = nil
	if err := eachStreamFrame(padded, func(f streamFrame) { got = append(got, hex.EncodeToString(f.data)) }); err != nil || !slices.Equal(got, []string{"0004"}) {
		t.Errorf("after padding: %v, %v", got, err)
	}
}

// A watch ends watchTTL after its connection came, with its own timer: before, a sweep every
// FlowTTL/3 kept it up to twice as long (review round 1 of #128).
func TestWatchEndsOnTime(t *testing.T) {
	defer func(d time.Duration) { watchTTL = d }(watchTTL)
	watchTTL = 100 * time.Millisecond
	r := run(t, Config{}, ok)
	r.s.mu.Lock()
	w := r.s.newWatch("192.0.2.1:443", netip.MustParsePrefix("192.0.2.0/24"), Version1)
	w.secrets = [][]byte{bytes.Repeat([]byte{7}, 32)}
	r.s.mu.Unlock()
	start := time.Now()
	for {
		r.s.mu.Lock()
		n := r.s.watches.Len()
		r.s.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Since(start) > 2*time.Second {
			t.Fatal("the watch outlived its time")
		}
		time.Sleep(5 * time.Millisecond)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.abandoned || w.secrets != nil {
		t.Errorf("the watch kept its secret: abandoned %v", w.abandoned)
	}
}

// The key log hands a secret to the watch of its random only, and drops every other line.
func TestKeyLog(t *testing.T) {
	r := run(t, Config{}, ok)
	random := bytes.Repeat([]byte{0x5a}, 32)
	w := &h3watch{s: r.s, key: "192.0.2.1:443", largest: -1}
	r.s.mu.Lock()
	r.s.randoms[string(random)] = w
	r.s.mu.Unlock()
	secret := strings.Repeat("ab", 32)
	l := keyLog{r.s}
	for _, line := range []string{
		"CLIENT_HANDSHAKE_TRAFFIC_SECRET " + hex.EncodeToString(random) + " " + secret + "\n",
		"SERVER_TRAFFIC_SECRET_0 " + hex.EncodeToString(random) + " " + secret + "\n",
		"CLIENT_TRAFFIC_SECRET_0 " + strings.Repeat("00", 32) + " " + secret + "\n",
		"CLIENT_TRAFFIC_SECRET_0 zz " + secret + "\n",
	} {
		if n, err := l.Write([]byte(line)); n != len(line) || err != nil {
			t.Errorf("%q: %d %v", line, n, err)
		}
	}
	if len(w.secrets) != 0 {
		t.Fatal("a secret came from another line")
	}
	l.Write([]byte("CLIENT_TRAFFIC_SECRET_0 " + hex.EncodeToString(random) + " " + secret + "\n"))
	r.s.mu.Lock()
	_, still := r.s.randoms[string(random)]
	r.s.mu.Unlock()
	if len(w.secrets) != 1 || hex.EncodeToString(w.secrets[0]) != secret || still {
		t.Errorf("secrets %d, random still listed %v", len(w.secrets), still)
	}
}
