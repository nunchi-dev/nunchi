package quiccap

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// rewriteConn hands a server other datagrams than the first one that a client sent. What the server
// sends does not arrive until the client has sent another one, so the client sends all again.
type rewriteConn struct {
	*net.UDPConn
	rewrite func(first []byte) [][]byte
	from    net.Addr
	next    [][]byte
	done    bool
	deaf    atomic.Bool
}

func (c *rewriteConn) WriteTo(p []byte, to net.Addr) (int, error) {
	if c.deaf.Load() {
		return len(p), nil
	}
	return c.UDPConn.WriteTo(p, to)
}

func (c *rewriteConn) ReadFrom(p []byte) (int, net.Addr, error) {
	if len(c.next) == 0 {
		n, addr, err := c.UDPConn.ReadFrom(p)
		if err != nil || c.done {
			c.deaf.Store(false)
			return n, addr, err
		}
		c.deaf.Store(true)
		c.done, c.from, c.next = true, addr, c.rewrite(slices.Clone(p[:n]))
	}
	n := copy(p, c.next[0])
	c.next = c.next[1:]
	return n, c.from, nil
}

// A client can have the capture read another ClientHello than the one that its handshake is made
// with: by sending bytes of it twice, or in a packet that quic-go drops. Its first flight is kept,
// but nothing is told from its ClientHello.
func TestAnotherClientHelloThanTheHandshakes(t *testing.T) {
	seal := func(keys *initialKeys, h longHeader, pn uint64, frames ...[]byte) []byte {
		return sealClientInitial(t, keys, h.dcid, h.scid, byte(pn), bytes.Join(frames, nil))
	}
	for name, rewrite := range map[string]func(real, decoy []byte, seal func(pn uint64, frames ...[]byte) []byte) [][]byte{
		"as it is": func(real, _ []byte, seal func(uint64, ...[]byte) []byte) [][]byte {
			return [][]byte{seal(0, cryptoFrame(0, real))}
		},
		"a frame that comes twice": func(real, _ []byte, seal func(uint64, ...[]byte) []byte) [][]byte {
			return [][]byte{seal(0, cryptoFrame(10, real[10:]), cryptoFrame(5, real[5:]), cryptoFrame(0, real[:10]))}
		},
		"a longer frame with other bytes": func(real, decoy []byte, seal func(uint64, ...[]byte) []byte) [][]byte {
			return [][]byte{seal(0, cryptoFrame(10, decoy[10:len(decoy)-1]), cryptoFrame(10, real[10:]), cryptoFrame(0, real[:10]))}
		},
		"one whose ClientHello looks the same": func(real, _ []byte, seal func(uint64, ...[]byte) []byte) [][]byte {
			decoy := slices.Clone(real)
			decoy[20] ^= 1 // in its random
			return [][]byte{seal(0, cryptoFrame(10, decoy[10:len(decoy)-1]), cryptoFrame(10, real[10:]), cryptoFrame(0, real[:10]))}
		},
		"a packet that is dropped": func(real, decoy []byte, seal func(uint64, ...[]byte) []byte) [][]byte {
			return [][]byte{seal(0, cryptoFrame(0, real[:10])), seal(0, cryptoFrame(10, decoy[10:]))}
		},
	} {
		t.Run(name, func(t *testing.T) {
			var real, decoy []byte
			rec := probe.NewMemoryRecorder()
			cert, pool := selfSigned(t)
			// The server's own choice of a configuration for a client is made as before.
			conf := &tls.Config{Certificates: []tls.Certificate{cert}}
			s, err := New(Config{}, rec, &tls.Config{GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) { return conf, nil }}, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") }))
			if err != nil {
				t.Fatal(err)
			}
			udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
			if err != nil {
				t.Fatal(err)
			}
			pc := &rewriteConn{UDPConn: udp, rewrite: func(first []byte) [][]byte {
				h, err := parseLongHeader(first)
				if err != nil {
					t.Error(err)
					return [][]byte{first}
				}
				keys, err := newInitialKeys(h.version, h.dcid)
				if err != nil {
					t.Error(err)
					return [][]byte{first}
				}
				stream := new(cryptoStream)
				eachPacket(first, keys, func(_ longHeader, _ *uint64, _ int, payload []byte) {
					_ = eachFrame(payload, func(fr frame) { stream.add(fr.offset, fr.data) })
				})
				var whole bool
				if real, whole = stream.hello(); !whole {
					t.Errorf("a ClientHello of %d bytes is not whole", len(real))
					return [][]byte{first}
				}
				decoy = bytes.Replace(real, []byte("localhost"), []byte("elsewhere"), 1)
				return rewrite(real, decoy, func(pn uint64, frames ...[]byte) []byte { return seal(keys, h, pn, frames...) })
			}}
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan error, 1)
			go func() { done <- s.Serve(ctx, pc) }()
			defer func() { cancel(); <-done }()

			tr := &http3.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "localhost", CurvePreferences: []tls.CurveID{tls.X25519}}}
			defer tr.Close()
			resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("https://" + udp.LocalAddr().String() + "/")
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			conns := rec.Conns()
			if len(conns) != 1 || len(conns[0].Captures) != 1 {
				t.Fatalf("recorded %+v", conns)
			}
			var m Initial
			if err := json.Unmarshal(conns[0].Captures[0].Meta, &m); err != nil {
				t.Fatal(err)
			}
			want := name == "as it is" || name == "a frame that comes twice"
			content := conns[0].Captures[0].Content
			if m.Complete != want || (len(m.TLSExtensions) > 0) != want || (m.SNI == "localhost") != want || len(m.Datagrams) == 0 {
				t.Errorf("the flight: %+v", m)
			}
			if bytes.Equal(content, real) != want || len(content) != len(real) {
				t.Errorf("a ClientHello of %d bytes is recorded, of %d", len(content), len(real))
			}
		})
	}
}
