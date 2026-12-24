package quiccap

import (
	"bytes"
	"crypto/tls"
	"encoding/binary"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// What anyone can send, with a forged address, is parsed before the sender has proven anything:
// the frames of a packet that is sealed as a client's is, the ClientHello in them, and whatever
// bytes a datagram has. None of it may take long, or much memory, or end the server.

// within ends the test when f takes more than a second.
func within(t *testing.T, f func()) {
	t.Helper()
	done := make(chan struct{})
	go func() { defer close(done); f() }()
	select {
	case <-done:
	case <-time.After(time.Second):
		panic("it does not end") // and takes the memory of every test after this one
	}
}

// Every frame type may be written in more bytes than it needs. A PADDING frame of 0x40 0x00 was
// read as one that takes no byte, again and again, until the process had no memory left.
func TestFrameTypesOfAnyLength(t *testing.T) {
	for name, c := range map[string]struct {
		p    []byte
		want []Frame
	}{
		"padding in 2 bytes":            {[]byte{0x40, 0x00}, []Frame{{Type: "padding", Length: 2}}},
		"padding in 4 bytes":            {[]byte{0x80, 0, 0, 0}, []Frame{{Type: "padding", Length: 4}}},
		"padding in 8 bytes":            {[]byte{0xc0, 0, 0, 0, 0, 0, 0, 0}, []Frame{{Type: "padding", Length: 8}}},
		"padding in 2 bytes, then more": {[]byte{0x40, 0x00, 0, 0, 0x40, 0x00, 0x01}, []Frame{{Type: "padding", Length: 4}, {Type: "padding", Length: 2}, {Type: "ping"}}},
		"ping in 2 bytes":               {[]byte{0x40, 0x01, 0x01}, []Frame{{Type: "ping"}, {Type: "ping"}}},
	} {
		t.Run(name, func(t *testing.T) {
			within(t, func() {
				got, err := parseFrames(c.p)
				if err != nil || len(got) != len(c.want) {
					t.Errorf("%+v, %v", got, err)
					return
				}
				for i := range got {
					if got[i].Type != c.want[i].Type || got[i].Length != c.want[i].Length {
						t.Errorf("frame %d: %+v, want %+v", i, got[i], c.want[i])
					}
				}
			})
		})
	}
}

// The same from a socket: one datagram, before anything is known of its sender.
func TestCraftedInitialDoesNotStopTheServer(t *testing.T) {
	s := newTestServer(t, Config{})
	dcid := unhex(t, "0001020304050607")
	keys, err := newInitialKeys(Version1, dcid)
	if err != nil {
		t.Fatal(err)
	}
	d := sealClientInitial(t, keys, dcid, nil, 0, []byte{0x40, 0x00})
	within(t, func() { s.track(d, &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}) })
}

// A packet lists no more than maxFrames.
func TestFramesOfAPacketAreBounded(t *testing.T) {
	frames, err := parseFrames(bytes.Repeat([]byte{0x01}, 4*maxFrames))
	if err == nil || len(frames) != maxFrames {
		t.Fatalf("%d frames, %v", len(frames), err)
	}
}

func FuzzParseFrames(f *testing.F) {
	f.Add([]byte{0x40, 0x00})
	f.Add([]byte{0x80, 0, 0, 0, 0xc0, 0, 0, 0, 0, 0, 0, 0})
	f.Add([]byte{0x02, 0x00, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00}) // an ACK of 2^62-1 ranges
	f.Add([]byte{0x03, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01})
	f.Add([]byte{0x06, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00})
	f.Add([]byte{0x06, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff})
	f.Add(bytes.Repeat([]byte{0x06, 0x00, 0x00}, 400))
	f.Add([]byte{0x06, 0x00, 0x04, 0x01, 0x00, 0x00, 0x00, 0x1c, 0x00})
	f.Fuzz(func(t *testing.T, p []byte) {
		if len(p) > 1452 {
			return // no datagram holds it
		}
		frames, total := 0, 0
		_ = eachFrame(p, func(fr frame) {
			frames++
			total += max(1, fr.length)
			if end := fr.offset + uint64(len(fr.data)); end > maxCryptoOffset || fr.typ != "crypto" && end != 0 {
				t.Fatalf("a frame of type %s with data up to %d", fr.typ, end)
			}
		})
		if frames > maxFrames || total > len(p) {
			t.Fatalf("%d frames, of %d bytes, in %d", frames, total, len(p))
		}
	})
}

// parts cuts data into payloads of packets, each behind its length, one more than a flight keeps.
func parts(data []byte) (out [][]byte) {
	for len(data) >= 2 && len(out) <= maxFlowDatagrams {
		n := min(int(binary.BigEndian.Uint16(data))%1100, len(data)-2)
		out = append(out, data[2:2+n])
		data = data[2+n:]
	}
	return out
}

func FuzzFlight(f *testing.F) {
	f.Add([]byte{0, 2, 0x40, 0x00})
	f.Add(append([]byte{0x04, 0x00}, bytes.Repeat([]byte{0x06, 0x00, 0x00}, 342)...))
	f.Add(append([]byte{0x04, 0x00}, bytes.Repeat([]byte{0x06, 0x00, 0x01, 0x01}, 256)...))
	f.Add([]byte{0, 8, 0x06, 0x02, 0x04, 0, 1, 0xaa, 0xbb, 0, 0, 6, 0x06, 0x00, 0x03, 1, 0, 0}) // out of order, overlapping
	hello := readHex(f, "rfc9001-a2-crypto-frame.hex")
	f.Add(append([]byte{0, byte(len(hello))}, hello...))
	dcid, scid := []byte{0, 1, 2, 3, 4, 5, 6, 7}, []byte{8, 9}
	keys, err := newInitialKeys(Version1, dcid)
	if err != nil {
		f.Fatal(err)
	}
	cert, _ := selfSigned(f)
	f.Fuzz(func(t *testing.T, data []byte) {
		s, err := New(Config{}, probe.NewMemoryRecorder(), &tls.Config{Certificates: []tls.Certificate{cert}}, http.NotFoundHandler())
		if err != nil {
			t.Fatal(err)
		}
		src := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}
		for pn, p := range parts(data) {
			s.track(sealClientInitial(t, keys, dcid, scid, byte(pn), p), src)
		}
		fl := flowOf(s, src.String())
		if fl == nil {
			return
		}
		if len(fl.datagrams) > maxFlowDatagrams {
			t.Fatalf("%d datagrams are kept", len(fl.datagrams))
		}
		m, hello := fl.describe("h3")
		if len(hello) > maxHello || m.Complete && len(hello) < 4 {
			t.Fatalf("a ClientHello of %d bytes, whole %v", len(hello), m.Complete)
		}
		if n := metaSize(m.bounded()); n > maxMetaBytes {
			t.Fatalf("a meta of %d bytes", n)
		}
	})
}

func FuzzDatagram(f *testing.F) {
	f.Add(readHex(f, "rfc9001-a2-packet.hex"))
	f.Add([]byte{0xc0, 0, 0, 0, 1, 0, 0, 0, 0})                                              // an Initial without a packet number
	f.Add([]byte{0xf0, 0, 0, 0, 1, 0, 0})                                                    // a Retry
	f.Add([]byte{0xe0, 0, 0, 0, 1, 0, 0, 0, 0xe0, 0, 0, 0, 1, 0, 0, 0})                      // empty Handshake packets
	f.Add([]byte{0xc0, 0, 0, 0, 1, 20, 1, 2, 3})                                             // a connection ID that is cut off
	f.Add([]byte{0xc0, 0, 0, 0, 1, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff})    // a token of 2^62-1 bytes
	f.Add([]byte{0xc0, 0, 0, 0, 1, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff}) // a packet of 2^62-1 bytes
	version2 := []byte{0xd0, 0x6b, 0x33, 0x43, 0xcf, 8, 1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 21}
	f.Add(append(version2, make([]byte, 21)...))
	cert, _ := selfSigned(f)
	f.Fuzz(func(t *testing.T, b []byte) {
		if h, err := parseLongHeader(b); err == nil {
			if h.end < 7 || h.end > len(b) || h.typ != "retry" && (h.pnOffset < 7 || h.pnOffset > h.end) {
				t.Fatalf("a packet of %d bytes with its number at %d, in %d bytes", h.end, h.pnOffset, len(b))
			}
			if keys, err := newInitialKeys(h.version, h.dcid); err == nil {
				packets := 0
				eachPacket(b, keys, func(longHeader, *uint64, int, []byte) { packets++ })
				if packets*7 > len(b) {
					t.Fatalf("%d packets in %d bytes", packets, len(b))
				}
			}
		}
		s, err := New(Config{}, probe.NewMemoryRecorder(), &tls.Config{Certificates: []tls.Certificate{cert}}, http.NotFoundHandler())
		if err != nil {
			t.Fatal(err)
		}
		src := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}
		whole := make([]byte, max(minInitialDatagram, len(b)))
		copy(whole, b)
		for range 2 {
			s.track(whole, src)
		}
		if fl := flowOf(s, src.String()); fl != nil {
			fl.describe("h3")
		}
	})
}

func FuzzParseClientHello(f *testing.F) {
	f.Add(readHex(f, "rfc9001-a2-crypto-frame.hex")[4:])
	f.Add([]byte{1, 0, 0, 0})
	ext := func(typ byte, data ...byte) []byte {
		return append([]byte{0, typ, byte(len(data) >> 8), byte(len(data))}, data...)
	}
	hello := func(exts []byte) []byte {
		body := append(make([]byte, 34), 0, 0, 0, 0, byte(len(exts)>>8), byte(len(exts)))
		body = append(body, exts...)
		return append([]byte{1, 0, byte(len(body) >> 8), byte(len(body))}, body...)
	}
	f.Add(hello(ext(0, 0, 3, 0, 0, 0)))          // an empty server name
	f.Add(hello(ext(0x10, 0, 4, 0, 0, 0, 0)))    // empty protocols
	f.Add(hello(ext(0x39, 0, 0, 0, 0, 0x1b, 0))) // empty parameters
	f.Add(hello(ext(0x39, 0xc0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)))
	f.Fuzz(func(t *testing.T, b []byte) {
		h, err := parseClientHello(b)
		if err != nil {
			return
		}
		if 4*len(h.Extensions) > len(b) || len(h.ALPN) > len(b) || 2*len(h.Params) > len(b) || len(h.SNI) > len(b) {
			t.Fatalf("%d extensions, %d protocols, %d parameters of %d bytes", len(h.Extensions), len(h.ALPN), len(h.Params), len(b))
		}
	})
}

// The 1-RTT side of HTTP/3 SETTINGS capture: the frames of an opened packet, and the start of a
// stream read as the control stream, stay within their bounds whatever comes (review round 1 of
// #128).
func FuzzStreamFrames(f *testing.F) {
	f.Add([]byte{0x01, 0x0a, 0x02, 0x06, 0x00, 0x04, 0x03, 0x06, 0x40, 0x64})
	f.Add([]byte{0x02, 0x05, 0x00, 0x01, 0x00, 0x00, 0x01, 0x0e, 0x02, 0x03, 0x02, 0x00, 0x04})
	f.Add(append(make([]byte, 300), 0x08, 0x02, 0x00, 0x04, 0x03, 0x06, 0x40, 0x64))
	f.Add([]byte{0x0f, 0xc0, 0, 0, 0, 0, 0, 0, 2, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00})
	f.Fuzz(func(t *testing.T, p []byte) {
		frames, bytes := 0, 0
		_ = eachStreamFrame(p, func(f streamFrame) {
			frames++
			bytes += len(f.data)
		})
		if frames > maxFrames || bytes > len(p) {
			t.Fatalf("%d frames, %d bytes of data, in %d bytes", frames, bytes, len(p))
		}
		u := &uniStream{b: make([]byte, maxControlPrefix), came: make([]byte, maxControlPrefix/8)}
		u.add(0, p)
		if c, _ := u.control("i", 2); c != nil {
			if len(c.content) > maxControlPrefix || c.meta.Settings == nil || len(c.meta.Settings) > maxSettings {
				t.Fatalf("a capture of %d bytes with %d settings", len(c.content), len(c.meta.Settings))
			}
			if n := settingsMetaSize(c.meta); n > 8<<10 {
				t.Fatalf("a meta of %d bytes", n)
			}
		}
	})
}
