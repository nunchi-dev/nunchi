package quiccap

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"net"
	"runtime"
	"slices"
	"testing"
)

// A first flight of PING frames, one per byte with PADDING in between, made the meta list a
// frame for every byte: 8 datagrams took over 200 KiB of JSON, and the bundle copies the meta
// for each of a session's connections. The stored meta keeps the datagrams and leaves the
// packets out.
func TestCraftedFirstFlightKeepsItsMetaSmall(t *testing.T) {
	s := newTestServer(t, Config{})
	odcid, scid := unhex(t, "0001020304050607"), unhex(t, "a0a1a2a3a4a5a6a7")
	keys, err := newInitialKeys(Version1, odcid)
	if err != nil {
		t.Fatal(err)
	}
	pings := bytes.Repeat([]byte{0x01, 0x00}, 569) // PING, then PADDING of one byte
	// The first Initial starts the flow with the start of a ClientHello, which never completes.
	hello := readHex(t, "rfc9001-a2-crypto-frame.hex")[4:20]
	src := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 50000}
	s.track(sealClientInitial(t, keys, odcid, scid, 0, append(cryptoFrame(0, hello), pings...)), src)
	for pn := byte(1); pn < maxFlowDatagrams; pn++ {
		s.track(sealClientInitial(t, keys, odcid, scid, pn, append(pings, pings[:18]...)), src)
	}
	f := flowOf(s, src.String())
	if f == nil || len(metaOf(f).Datagrams) != maxFlowDatagrams || len(metaOf(f).Packets) != maxFlowDatagrams {
		t.Fatal("the crafted flight was not tracked")
	}
	m := metaOf(f)
	if n := metaSize(m); n <= maxMetaBytes {
		t.Fatalf("the crafted meta takes %d bytes; the test no longer crafts a large one", n)
	}
	b := m.bounded()
	t.Logf("crafted meta %d bytes, stored %d", metaSize(m), metaSize(b))
	if n := metaSize(b); n > maxMetaBytes {
		t.Fatalf("bounded meta of %d bytes", n)
	}
	if b.Packets != nil || !slices.Equal(b.Omitted, []string{"packets"}) {
		t.Fatalf("packets %d, omitted %q", len(b.Packets), b.Omitted)
	}
	if !slices.Equal(b.Datagrams, m.Datagrams) || !slices.Equal(b.DatagramSizes, m.DatagramSizes) || b.DCID != m.DCID {
		t.Fatal("the bounded meta lost raw evidence")
	}
	if len(metaOf(f).Packets) != maxFlowDatagrams || metaOf(f).Omitted != nil {
		t.Fatal("bounded changed the flow's meta")
	}

	// A browser's first flight is kept whole.
	real := newTestServer(t, Config{})
	from := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 8), Port: 50000}
	real.track(craftedInitial(t, 1), from)
	whole := metaOf(flowOf(real, from.String()))
	if !whole.Complete || len(whole.TransportParameters) == 0 {
		t.Fatal("the RFC 9001 first flight was not tracked")
	}
	if kept := whole.bounded(); kept.Omitted != nil || len(kept.Packets) != len(whole.Packets) || kept.SNI != whole.SNI {
		t.Fatalf("a real first flight lost %q", kept.Omitted)
	}
}

// The first flights that wait for their connections come from anyone, with any address. What they
// hold is their datagrams, whatever is in these: 256 flights here, each of eight datagrams full of
// small frames.
func TestWaitingFlightsTakeLittleMemory(t *testing.T) {
	for name, frames := range map[string][]byte{
		"PING":                           bytes.Repeat([]byte{0x01, 0x00}, 560),
		"CRYPTO of a byte, all the same": bytes.Repeat([]byte{0x06, 0x00, 0x01, 0x01}, 280),
		"CRYPTO without a byte":          bytes.Repeat([]byte{0x06, 0x00, 0x00}, 373),
		"CRYPTO of a byte, far off":      bytes.Repeat([]byte{0x06, 0x7f, 0xff, 0x01, 0x01}, 224),
	} {
		t.Run(name, func(t *testing.T) {
			const flights = 256
			s := newTestServer(t, Config{MaxFlows: flights})
			odcid, scid := unhex(t, "0001020304050607"), unhex(t, "a0a1a2a3a4a5a6a7")
			keys, err := newInitialKeys(Version1, odcid)
			if err != nil {
				t.Fatal(err)
			}
			hello := readHex(t, "rfc9001-a2-crypto-frame.hex")[4:20]
			var flight [][]byte
			for pn := range byte(maxFlowDatagrams) {
				d := sealClientInitial(t, keys, odcid, scid, pn, append(cryptoFrame(0, hello), frames...))
				flight = append(flight, append(d, make([]byte, 252)...)) // the longest that quic-go reads
			}
			heap := func() uint64 {
				var m runtime.MemStats
				runtime.GC()
				runtime.ReadMemStats(&m)
				return m.HeapAlloc
			}
			before := heap()
			for i := range flights {
				for _, d := range flight {
					s.track(d, &net.UDPAddr{IP: net.IPv4(10, byte(i>>8), byte(i), 1), Port: 443})
				}
			}
			each := int64(heap()-before) / flights
			if f := flowOf(s, "10.0.0.1:443"); s.flows.Len() != flights || f == nil || len(f.datagrams) != maxFlowDatagrams {
				t.Fatalf("%d flights wait", s.flows.Len())
			}
			if each > 35<<10 {
				t.Errorf("a flight of %d datagrams takes %d bytes", maxFlowDatagrams, each)
			}
			t.Logf("a flight takes %d bytes", each)
			runtime.KeepAlive(s)
		})
	}
}

// Transport parameters of two bytes each take about 25 bytes of JSON apiece; when the packets
// alone do not make room, the members read from the ClientHello go too.
func TestTransportParameterFloodKeepsItsMetaSmall(t *testing.T) {
	m := Initial{Instance: "h3", Version: Version1, DCID: "0001020304050607", Complete: true, SNI: "example.com", ALPN: []string{"h3"}}
	for range maxFlowDatagrams {
		d := make([]byte, 1452)
		if _, err := rand.Read(d); err != nil {
			t.Fatal(err)
		}
		m.Datagrams = append(m.Datagrams, base64.StdEncoding.EncodeToString(d))
		m.DatagramSizes = append(m.DatagramSizes, len(d))
	}
	m.Packets = []Packet{{Type: "initial", Length: 1452}}
	for range 4000 {
		m.TransportParameters = append(m.TransportParameters, TransportParameter{ID: "0x1b", Value: "", Name: "max_ack_delay"})
		m.TLSExtensions = append(m.TLSExtensions, 0xfe0d)
	}
	b := m.bounded()
	t.Logf("crafted meta %d bytes, stored %d", metaSize(m), metaSize(b))
	if n := metaSize(b); n > maxMetaBytes {
		t.Fatalf("bounded meta of %d bytes", n)
	}
	want := []string{"packets", "tlsExtensions", "alpn", "sni", "transportParameters"}
	if !slices.Equal(b.Omitted, want) || b.TransportParameters != nil || b.SNI != "" || !b.Complete {
		t.Fatalf("omitted %q, %d parameters, SNI %q", b.Omitted, len(b.TransportParameters), b.SNI)
	}
	if !slices.Equal(b.Datagrams, m.Datagrams) {
		t.Fatal("the bounded meta lost raw evidence")
	}
}
