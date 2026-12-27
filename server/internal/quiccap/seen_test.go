package quiccap

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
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
		"a packet that comes twice": func(real, _ []byte, seal func(uint64, ...[]byte) []byte) [][]byte {
			first := seal(0, cryptoFrame(0, real[:10]))
			return [][]byte{first, first, seal(0, cryptoFrame(0, real[:10])), seal(1, cryptoFrame(10, real[10:]))}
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
			if len(conns) != 1 || len(initials(conns[0])) != 1 {
				t.Fatalf("recorded %+v", conns)
			}
			var m Initial
			if err := json.Unmarshal(initials(conns[0])[0].Meta, &m); err != nil {
				t.Fatal(err)
			}
			want := name == "as it is" || name == "a frame that comes twice" || name == "a packet that comes twice"
			content := initials(conns[0])[0].Content
			if m.Complete != want || (len(m.TLSExtensions) > 0) != want || (m.SNI == "localhost") != want || len(m.Datagrams) == 0 {
				t.Errorf("the flight: %+v", m)
			}
			if bytes.Equal(content, real) != want || len(content) != len(real) {
				t.Errorf("a ClientHello of %d bytes is recorded, of %d", len(content), len(real))
			}
		})
	}
}

// decoyConn sends one datagram more, before the n-th that its client sends.
type decoyConn struct {
	*net.UDPConn
	decoy []byte
	n     atomic.Int64
}

func (c *decoyConn) WriteTo(p []byte, to net.Addr) (int, error) {
	if c.n.Add(-1) == 0 {
		if _, err := c.UDPConn.WriteTo(c.decoy, to); err != nil {
			return 0, err
		}
	}
	return c.UDPConn.WriteTo(p, to)
}

// A client sends another first flight from its address while its connection is made, with another
// ClientHello. Whichever of the two is recorded, that one is not told to be the handshake's.
func TestAnotherFlightFromTheSameAddress(t *testing.T) {
	for _, retry := range []bool{false, true} {
		for n := 1; n <= 5; n++ {
			t.Run(fmt.Sprintf("with Retry %v, before datagram %d", retry, n), func(t *testing.T) {
				rec := probe.NewMemoryRecorder()
				cert, pool := selfSigned(t)
				s, err := New(Config{RequireRetry: retry}, rec, &tls.Config{Certificates: []tls.Certificate{cert}}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					id, _ := store.ConnIDFrom(r.Context())
					_, _ = io.WriteString(w, id)
				}))
				if err != nil {
					t.Fatal(err)
				}
				pc, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(context.Background())
				done := make(chan error, 1)
				go func() { done <- s.Serve(ctx, pc) }()
				defer func() { cancel(); <-done }()

				udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
				if err != nil {
					t.Fatal(err)
				}
				defer udp.Close()
				client := &decoyConn{UDPConn: udp, decoy: craftedInitial(t, n)}
				client.n.Store(int64(n))
				tr := &http3.Transport{
					TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "localhost"},
					Dial: func(ctx context.Context, _ string, conf *tls.Config, qconf *quic.Config) (*quic.Conn, error) {
						return quic.DialEarly(ctx, client, pc.LocalAddr(), conf, qconf)
					},
				}
				defer tr.Close()
				resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("https://" + pc.LocalAddr().String() + "/")
				if err != nil {
					t.Fatal(err)
				}
				id, _ := io.ReadAll(resp.Body)
				resp.Body.Close()
				found := false
				for _, c := range rec.Conns() {
					found = found || c.Conn.ID == string(id)
					for _, capture := range initials(c) {
						var m Initial
						if err := json.Unmarshal(capture.Meta, &m); err != nil {
							t.Fatal(err)
						}
						t.Logf("complete %v, SNI %q, %d datagrams", m.Complete, m.SNI, len(m.Datagrams))
						if m.Complete && m.SNI != "localhost" || !m.Complete && (m.SNI != "" || m.TLSExtensions != nil) {
							t.Errorf("recorded %+v", m)
						}
					}
				}
				if !found {
					t.Errorf("connection %s is not recorded", id)
				}
			})
		}
	}
}

// Of several flights from an address the newest is the one of the connection that quic-go makes
// then. What comes of that one while the connection is being made goes to it.
func TestFlightsFromTheSameAddress(t *testing.T) {
	addr := &net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 4433}
	s := newTestServer(t, Config{})
	pin := func() *flow {
		t.Helper()
		ctx, err := s.pinFlow(context.Background(), &quic.ClientInfo{RemoteAddr: addr})
		if err != nil {
			t.Fatal(err)
		}
		return flightOf(ctx)
	}
	if pin() != nil {
		t.Error("a connection that sent nothing has a flight")
	}
	s.track(craftedInitial(t, 1), addr)
	one := flowOf(s, addr.String())
	s.track(craftedInitial(t, 2), addr)
	two := flowOf(s, addr.String())
	if one == two || pin() != two {
		t.Fatal("the connection's flight is not the newest")
	}
	if m, _ := two.describe("x"); m.Complete {
		t.Error("a flight that crypto/tls saw nothing of is complete")
	}
	if !metaOf(two).Complete {
		t.Error("a flight that crypto/tls saw is not complete")
	}
	s.track(craftedInitial(t, 2), addr) // once more: its client sends again
	if flowOf(s, addr.String()) != nil {
		t.Error("the flight of the connection that is being made starts another one")
	}
	s.track(craftedInitial(t, 3), addr) // the next connection
	three := flowOf(s, addr.String())
	if pin() != three {
		t.Error("the next connection's flight is not the newest")
	}
	s.unpin(addr.String(), two) // as when the one before ends
	if cur, _ := s.pinned.Get(addr.String()); cur != three {
		t.Error("a connection that ends takes the next one's flight along")
	}
}

// retryCounter counts the Retry packets that come to a client.
type retryCounter struct {
	net.PacketConn
	n atomic.Int64
}

func (c *retryCounter) ReadFrom(p []byte) (int, net.Addr, error) {
	n, addr, err := c.PacketConn.ReadFrom(p)
	if n > 0 && p[0]&0xf0 == 0xf0 { // a long header of QUIC v1, type Retry
		c.n.Add(1)
	}
	return n, addr, err
}

// tokenStore keeps the last token that a client got of a server.
type tokenStore struct {
	mu   sync.Mutex
	last *quic.ClientToken
	used int
}

func (s *tokenStore) Put(_ string, t *quic.ClientToken) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.last = t
}

func (s *tokenStore) Pop(string) *quic.ClientToken {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.last
	if s.last = nil; t != nil {
		s.used++
	}
	return t
}

// A client that comes back brings the token that the server gave it on its last connection. The
// server may not take it any more: then it has the client prove its address with a Retry, as a new
// one. The first flight is recorded in full either way.
func TestClientThatComesBack(t *testing.T) {
	for name, c := range map[string]struct{ restarted, moved, expired bool }{
		"soon":                          {},
		"after a restart of the server": {restarted: true},
		"from another address":          {moved: true},
		"when its token has expired":    {expired: true},
	} {
		t.Run(name, func(t *testing.T) {
			start := func() *running {
				return run(t, Config{RequireRetry: true}, ok, func(s *Server) {
					if c.expired {
						s.tokenAge = 1
					}
				})
			}
			tokens := &tokenStore{}
			sessions := tls.NewLRUClientSessionCache(1)
			// visit makes a connection from an address, and reports whether a Retry came for it.
			visit := func(r *running, from string) bool {
				t.Helper()
				udp, err := net.ListenPacket("udp4", from+":0")
				if err != nil {
					t.Skip(err) // not every system has more than one address for itself
				}
				defer udp.Close()
				addr, err := net.ResolveUDPAddr("udp4", r.addr)
				if err != nil {
					t.Fatal(err)
				}
				client := &retryCounter{PacketConn: udp}
				qtr := &quic.Transport{Conn: client}
				defer qtr.Close()
				conf := r.tls()
				conf.ClientSessionCache = sessions
				tr := &http3.Transport{
					TLSClientConfig: conf, QUICConfig: &quic.Config{TokenStore: tokens},
					Dial: func(ctx context.Context, _ string, conf *tls.Config, qconf *quic.Config) (*quic.Conn, error) {
						return qtr.DialEarly(ctx, addr, conf, qconf)
					},
				}
				defer tr.Close()
				resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("https://" + r.addr + "/")
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
				eventually(t, "a token of the server", func() bool {
					tokens.mu.Lock()
					defer tokens.mu.Unlock()
					return tokens.last != nil
				})
				conns := r.rec.Conns()
				i := slices.IndexFunc(conns, func(c probe.MemoryConn) bool { return c.Conn.Remote == udp.LocalAddr().String() })
				if i < 0 || len(initials(conns[i])) != 1 {
					t.Fatalf("recorded %+v", conns)
				}
				var m Initial
				if err := json.Unmarshal(initials(conns[i])[0].Meta, &m); err != nil {
					t.Fatal(err)
				}
				if !m.Complete || m.SNI != "localhost" || len(m.TLSExtensions) == 0 || len(m.TransportParameters) == 0 {
					t.Errorf("the first flight: complete %v, SNI %q, %d extensions, %d transport parameters", m.Complete, m.SNI, len(m.TLSExtensions), len(m.TransportParameters))
				}
				if len(m.Packets) == 0 || m.Packets[0].TokenLength == 0 {
					t.Errorf("the flight is not the one that proves the address: %+v", m.Packets)
				}
				return client.n.Load() > 0
			}

			r := start()
			if !visit(r, "127.0.0.1") {
				t.Error("no Retry for a new client")
			}
			if c.restarted {
				if err := r.stop(); err != nil {
					t.Fatal(err)
				}
				r = start()
			}
			from := "127.0.0.1"
			if c.moved {
				from = "127.0.0.2"
			}
			if retried, want := visit(r, from), c != struct{ restarted, moved, expired bool }{}; retried != want {
				t.Errorf("a Retry for the client that comes back: %v, want %v", retried, want)
			}
			tokens.mu.Lock()
			defer tokens.mu.Unlock()
			if tokens.used != 1 {
				t.Errorf("the client brought %d tokens", tokens.used)
			}
		})
	}
}

// A connection that stays open does not keep its first flight, which is recorded by then.
func TestRecordedFlightsAreForgotten(t *testing.T) {
	conns := make(chan context.Context, 1)
	r := run(t, Config{OnOpen: func(ctx context.Context, _, _ string) {
		if flightOf(ctx) == nil {
			t.Error("a connection has no flight when it opens")
		}
		conns <- ctx
	}}, ok)
	resp, err := r.client(t).Get("https://" + r.addr + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	ctx := <-conns
	eventually(t, "the flight is gone", func() bool {
		runtime.GC()
		return flightOf(ctx) == nil
	})
	if conns := r.rec.Conns(); len(conns) != 1 || len(initials(conns[0])) != 1 {
		t.Errorf("recorded %+v", conns)
	}
}

// Whatever crypto/tls tells of a ClientHello counts.
func TestHelloLike(t *testing.T) {
	full := func() *tls.ClientHelloInfo {
		return &tls.ClientHelloInfo{
			CipherSuites: []uint16{1, 2}, Extensions: []uint16{3, 4}, ServerName: "a", SupportedProtos: []string{"h3"},
			SupportedCurves: []tls.CurveID{5}, SupportedPoints: []uint8{6}, SignatureSchemes: []tls.SignatureScheme{7}, SupportedVersions: []uint16{8},
		}
	}
	for what, change := range map[string]func(*tls.ClientHelloInfo){
		"":                  func(*tls.ClientHelloInfo) {},
		"cipher suites":     func(i *tls.ClientHelloInfo) { i.CipherSuites[1]++ },
		"extensions":        func(i *tls.ClientHelloInfo) { i.Extensions = i.Extensions[:1] },
		"server name":       func(i *tls.ClientHelloInfo) { i.ServerName = "" },
		"protocols":         func(i *tls.ClientHelloInfo) { i.SupportedProtos[0] = "hq" },
		"groups":            func(i *tls.ClientHelloInfo) { i.SupportedCurves[0]++ },
		"point formats":     func(i *tls.ClientHelloInfo) { i.SupportedPoints = nil },
		"signature schemes": func(i *tls.ClientHelloInfo) { i.SignatureSchemes[0]++ },
		"versions":          func(i *tls.ClientHelloInfo) { i.SupportedVersions = append(i.SupportedVersions, 9) },
	} {
		other := full()
		change(other)
		if like := helloSeen(full()).like(helloSeen(other)); like != (what == "") {
			t.Errorf("with other %s: %v", what, like)
		}
	}
}
