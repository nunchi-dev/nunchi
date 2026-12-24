package quiccap

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// running is a Server on a loopback socket.
type running struct {
	s    *Server
	addr string
	pool *x509.CertPool
	rec  *probe.MemoryRecorder
	stop func() error // once
}

func run(t *testing.T, cfg Config, h http.HandlerFunc, set ...func(*Server)) *running {
	t.Helper()
	rec := probe.NewMemoryRecorder()
	cert, pool := selfSigned(t)
	s, err := New(cfg, rec, &tls.Config{Certificates: []tls.Certificate{cert}}, h)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range set {
		f(s)
	}
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Serve(ctx, pc) }()
	stop := sync.OnceValue(func() error {
		cancel()
		select {
		case err := <-done:
			return err
		case <-time.After(20 * time.Second):
			return errors.New("Serve did not end")
		}
	})
	t.Cleanup(func() {
		if err := stop(); err != nil {
			t.Error(err)
		}
	})
	return &running{s: s, addr: pc.LocalAddr().String(), pool: pool, rec: rec, stop: stop}
}

func (r *running) tls() *tls.Config {
	return &tls.Config{RootCAs: r.pool, ServerName: "localhost", NextProtos: []string{"h3"}}
}

func (r *running) client(t *testing.T) *http.Client {
	tr := &http3.Transport{TLSClientConfig: &tls.Config{RootCAs: r.pool, ServerName: "localhost"}}
	t.Cleanup(func() { tr.Close() })
	return &http.Client{Transport: tr, Timeout: 10 * time.Second}
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); !cond(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%s: not within 10 s", what)
		}
	}
}

func ok(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ok") }

// Every client proves its address before anything is counted for its network, and the first flight
// that is captured is the one that answers the Retry.
func TestClientsProveTheirAddress(t *testing.T) {
	var admitted, ended atomic.Int64
	var opened, closed sync.Map
	r := run(t, Config{
		RequireRetry: true,
		Admit: func(remote string) (func(), bool) {
			if !strings.HasPrefix(remote, "127.0.0.1:") {
				t.Errorf("admit %q", remote)
			}
			admitted.Add(1)
			return func() { ended.Add(1) }, true
		},
		OnOpen:  func(_ context.Context, id, remote string) { opened.Store(id, remote) },
		OnClose: func(id string) { closed.Store(id, true) },
	}, ok)

	// A forged source cannot answer the Retry that it never sees. Its victim gets one packet that
	// is shorter than what was sent for it.
	raw, err := net.Dial("udp4", r.addr)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	packet := craftedInitial(t, 7)
	for range 3 {
		if _, err := raw.Write(packet); err != nil {
			t.Fatal(err)
		}
		raw.SetReadDeadline(time.Now().Add(5 * time.Second))
		buf := make([]byte, 2048)
		n, err := raw.Read(buf)
		if err != nil {
			t.Fatal(err)
		}
		h, err := parseLongHeader(buf[:n])
		if err != nil || h.typ != "retry" || n >= len(packet)/4 {
			t.Fatalf("an answer of %d bytes, type %q, %v", n, h.typ, err)
		}
	}
	raw.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	if n, err := raw.Read(make([]byte, 2048)); err == nil {
		t.Fatalf("%d more bytes", n)
	}
	if admitted.Load() != 0 || len(r.rec.Conns()) != 0 {
		t.Fatalf("%d unproven connections were admitted, %d recorded", admitted.Load(), len(r.rec.Conns()))
	}

	c := r.client(t)
	resp, err := c.Get("https://" + r.addr + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	conns := r.rec.Conns()
	if admitted.Load() != 1 || len(conns) != 1 || len(initials(conns[0])) != 1 {
		t.Fatalf("%d admitted, connections %+v", admitted.Load(), conns)
	}
	var m Initial
	if err := json.Unmarshal(initials(conns[0])[0].Meta, &m); err != nil {
		t.Fatal(err)
	}
	if !m.Complete || len(m.Packets) == 0 || m.Packets[0].TokenLength == 0 || m.SNI != "localhost" {
		t.Fatalf("first flight %+v", m)
	}
	id := conns[0].Conn.ID
	if v, found := opened.Load(id); !found || v != conns[0].Conn.Remote {
		t.Fatalf("OnOpen got %v", v)
	}
	if ended.Load() != 0 {
		t.Fatal("an open connection was counted as ended")
	}
	c.Transport.(*http3.Transport).Close()
	eventually(t, "the connection ends", func() bool { _, found := closed.Load(id); return found && ended.Load() == 1 })
}

// A connection that its network has no place for is refused before its handshake, and nothing of
// it is recorded.
func TestConnectionsThatAreNotAdmitted(t *testing.T) {
	var asked atomic.Int64
	r := run(t, Config{RequireRetry: true, Admit: func(string) (func(), bool) { asked.Add(1); return nil, false }}, ok)
	if resp, err := r.client(t).Get("https://" + r.addr + "/"); err == nil {
		resp.Body.Close()
		t.Fatal("served")
	}
	if asked.Load() == 0 || len(r.rec.Conns()) != 0 {
		t.Fatalf("asked %d times, recorded %d connections", asked.Load(), len(r.rec.Conns()))
	}
	cert, _ := selfSigned(t)
	if _, err := New(Config{Admit: func(string) (func(), bool) { return nil, true }}, r.rec, &tls.Config{Certificates: []tls.Certificate{cert}}, http.HandlerFunc(ok)); err == nil {
		t.Fatal("New takes Admit without RequireRetry: anyone could spend the share of any network")
	}
}

func TestCapturesThatAreNotAdmitted(t *testing.T) {
	var asked, settings atomic.Int64
	r := run(t, Config{AdmitCapture: func(_ context.Context, id, remote string, n int) bool {
		if !strings.HasPrefix(id, "c_") || !strings.HasPrefix(remote, "127.0.0.1:") {
			t.Errorf("a capture of %d bytes of %q from %q", n, id, remote)
		}
		if n < 1200 { // the settings, a few bytes and their meta
			settings.Add(1)
		} else {
			asked.Add(1)
		}
		return false
	}}, ok)
	resp, err := r.client(t).Get("https://" + r.addr + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	eventually(t, "the settings are asked about", func() bool { return settings.Load() == 1 })
	if conns := r.rec.Conns(); asked.Load() != 1 || len(conns) != 1 || len(conns[0].Captures) != 0 {
		t.Fatalf("asked %d times: %+v", asked.Load(), conns)
	}
}

// A connection without a request is closed, whatever its client does to keep it open: it pings,
// and leaves open a stream that holds half a request.
func TestIdleConnectionsAreClosed(t *testing.T) {
	r := run(t, Config{IdleTimeout: 300 * time.Millisecond}, ok)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, err := quic.DialAddr(ctx, r.addr, r.tls(), &quic.Config{KeepAlivePeriod: 50 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	str, err := conn.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := str.Write([]byte{0x01, 0x40}); err != nil { // the start of a HEADERS frame
		t.Fatal(err)
	}
	select {
	case <-conn.Context().Done():
	case <-ctx.Done():
		t.Fatal("the connection stays open")
	}
	var app *quic.ApplicationError
	if err := context.Cause(conn.Context()); !errors.As(err, &app) || app.ErrorCode != quic.ApplicationErrorCode(http3.ErrCodeNoError) {
		t.Fatalf("closed with %v", err)
	}
}

// A request under way keeps its connection open, but not for longer than a request may take.
func TestRequestsEnd(t *testing.T) {
	read := make(chan error, 1)
	r := run(t, Config{IdleTimeout: 100 * time.Millisecond, RequestTimeout: 600 * time.Millisecond}, func(w http.ResponseWriter, req *http.Request) {
		_, err := io.ReadAll(req.Body)
		read <- err
		io.WriteString(w, "ok")
	})
	body, w := io.Pipe()
	defer w.Close()
	go w.Write([]byte("half of a body"))
	req, _ := http.NewRequest(http.MethodPost, "https://"+r.addr+"/", body)
	start := time.Now()
	go func() {
		if resp, err := r.client(t).Do(req); err == nil {
			resp.Body.Close()
		}
	}()
	select {
	case err := <-read:
		if took := time.Since(start); err == nil || took < 500*time.Millisecond {
			t.Fatalf("the body ended with %v after %v", err, took)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("a request that never ends is never given up")
	}
}

// No request is taken as 0-RTT data: whoever recorded a client's flight could send it again, with
// its cookies, from another address.
func TestNoEarlyData(t *testing.T) {
	r := run(t, Config{}, ok)
	conf := r.tls()
	conf.ClientSessionCache = tls.NewLRUClientSessionCache(4)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for i := range 2 {
		conn, err := quic.DialAddrEarly(ctx, r.addr, conf, &quic.Config{Allow0RTT: true})
		if err != nil {
			t.Fatal(err)
		}
		<-conn.HandshakeComplete()
		st := conn.ConnectionState()
		if st.Used0RTT {
			t.Error("0-RTT was accepted")
		}
		if i == 1 && !st.TLS.DidResume {
			t.Error("the second connection does not resume, so this shows nothing")
		}
		time.Sleep(200 * time.Millisecond) // for the session ticket
		conn.CloseWithError(0, "")
	}
}

// What one network sends of handshakes past its share is dropped before it costs anything. The
// packets of open connections, which have short headers, and other networks are not.
func TestHandshakesOfOneNetworkAreLimited(t *testing.T) {
	s := newTestServer(t, Config{MaxPerNetwork: 10})
	pc := &packets{}
	long, short := craftedInitial(t, 1), append([]byte{0x40}, make([]byte, 1300)...)
	for i := range 100 {
		pc.add(netip.AddrPortFrom(netip.AddrFrom4([4]byte{203, 0, 113, byte(i)}), 443), long)
	}
	pc.add(netip.MustParseAddrPort("203.0.113.1:443"), short)
	pc.add(netip.MustParseAddrPort("198.51.100.7:443"), long)
	cc := &capturingConn{PacketConn: pc, s: s}
	var longs, shorts, others int
	for {
		buf := make([]byte, 2048)
		_, from, err := cc.ReadFrom(buf)
		if err != nil {
			break
		}
		switch {
		case strings.HasPrefix(from.String(), "198."):
			others++
		case buf[0]&0x80 == 0:
			shorts++
		default:
			longs++
		}
	}
	if longs != 10 || shorts != 1 || others != 1 {
		t.Fatalf("read %d handshake datagrams of one network, %d others of it and %d of another network", longs, shorts, others)
	}
}

// packets is a socket with the datagrams that were added to it.
type packets struct {
	net.PacketConn
	list []struct {
		from netip.AddrPort
		b    []byte
	}
}

func (p *packets) add(from netip.AddrPort, b []byte) {
	p.list = append(p.list, struct {
		from netip.AddrPort
		b    []byte
	}{from, b})
}

func (p *packets) ReadFrom(b []byte) (int, net.Addr, error) {
	if len(p.list) == 0 {
		return 0, nil, net.ErrClosed
	}
	d := p.list[0]
	p.list = p.list[1:]
	return copy(b, d.b), net.UDPAddrFromAddrPort(d.from), nil
}

// endedByClient reports whether a request failed because the client itself closed its connection.
// http3's does, when the server has told it to send no more requests (GOAWAY), also under a request
// that it has just begun. A browser sends that one again, on another connection.
func endedByClient(err error) bool {
	e, ok := errors.AsType[*http3.Error](err)
	return ok && !e.Remote && e.ErrorCode == http3.ErrCodeNoError
}

// The answer that ends a connection arrives, whole, and so does one whose handler has returned just
// when the server ends.
func TestTheLastAnswerArrives(t *testing.T) {
	body := strings.Repeat("x", 100<<10)
	get := func(c *http.Client, url string) {
		t.Helper()
		resp, err := c.Get(url)
		if err != nil {
			t.Error(err)
			return
		}
		defer resp.Body.Close()
		if b, err := io.ReadAll(resp.Body); err != nil || string(b) != body {
			t.Errorf("%d bytes of %d came, %v", len(b), len(body), err)
		}
	}
	t.Run("of a connection", func(t *testing.T) {
		r := run(t, Config{}, func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Connection", "close")
			io.WriteString(w, body)
		})
		for range 100 {
			get(r.client(t), "https://"+r.addr+"/")
		}
	})
	t.Run("of a server", func(t *testing.T) {
		for range 20 {
			returned := make(chan struct{})
			r := run(t, Config{}, func(w http.ResponseWriter, _ *http.Request) {
				defer close(returned)
				io.WriteString(w, body)
			})
			go func() { <-returned; _ = r.stop() }()
			get(r.client(t), "https://"+r.addr+"/")
			if err := r.stop(); err != nil {
				t.Error(err)
			}
		}
	})
}

// A handler ends the connection of its request with the header that does so over HTTP/1.1 and
// HTTP/2. The answer has no such header, the requests under way are answered, and the client's
// next one makes a connection of its own.
func TestAnswerThatEndsItsConnection(t *testing.T) {
	entered, leave := make(chan struct{}), make(chan struct{})
	r := run(t, Config{}, func(w http.ResponseWriter, req *http.Request) {
		id, _ := store.ConnIDFrom(req.Context())
		switch req.URL.Path {
		case "/slow":
			close(entered)
			<-leave
		case "/last":
			w.Header().Set("Connection", "close")
		case "/last-empty":
			w.Header().Set("Connection", "close")
			return
		}
		io.WriteString(w, id)
	})
	c := r.client(t)
	get := func(path string) string {
		t.Helper()
		resp, err := c.Get("https://" + r.addr + path)
		if endedByClient(err) {
			resp, err = c.Get("https://" + r.addr + path)
		}
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if v := resp.Header.Get("Connection"); v != "" {
			t.Errorf("%s: Connection: %s", path, v)
		}
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	first := get("/")
	slow := make(chan string, 1)
	go func() {
		resp, err := c.Get("https://" + r.addr + "/slow")
		if err != nil {
			slow <- err.Error()
			return
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		slow <- string(b)
	}()
	<-entered
	if id := get("/last"); id != first {
		t.Fatalf("/last came on %s, the first request on %s", id, first)
	}
	eventually(t, "a request comes on another connection", func() bool { return get("/") != first })
	close(leave)
	if id := <-slow; id != first {
		t.Errorf("the request under way: %q", id)
	}
	second := get("/")
	get("/last-empty")
	eventually(t, "a request comes on a third connection", func() bool { return get("/") != second })
}

// A shutdown lets the requests under way end, and does not wait for connections without one.
func TestShutdown(t *testing.T) {
	entered := make(chan struct{})
	r := run(t, Config{}, func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/slow" {
			close(entered)
			time.Sleep(500 * time.Millisecond)
		}
		io.WriteString(w, "ok")
	})
	idle := r.client(t)
	if resp, err := idle.Get("https://" + r.addr + "/"); err != nil {
		t.Fatal(err)
	} else {
		resp.Body.Close()
	}
	slow := make(chan string, 1)
	go func() {
		resp, err := r.client(t).Get("https://" + r.addr + "/slow")
		if err != nil {
			slow <- err.Error()
			return
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			slow <- err.Error()
			return
		}
		slow <- string(b)
	}()
	<-entered
	if err := r.stop(); err != nil {
		t.Fatal(err)
	}
	if got := <-slow; got != "ok" {
		t.Errorf("the request under way: %s", got)
	}
}

func TestShutdownOfIdleConnectionsIsQuick(t *testing.T) {
	r := run(t, Config{}, ok)
	if resp, err := r.client(t).Get("https://" + r.addr + "/"); err != nil {
		t.Fatal(err)
	} else {
		resp.Body.Close()
	}
	// Nor does it wait for a client that does not heed the GOAWAY.
	conn, err := quic.DialAddr(t.Context(), r.addr, r.tls(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseWithError(0, "")
	eventually(t, "both connections are served", func() bool {
		r.s.mu.Lock()
		defer r.s.mu.Unlock()
		return len(r.s.open) == 2
	})
	start := time.Now()
	if err := r.stop(); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > shutdownGrace/2 {
		t.Errorf("the shutdown took %v", took)
	}
}

// A server that ends makes no more connections, though its clients are told to send what follows on
// another one: nobody would serve it.
func TestNoConnectionIsMadeAtTheEnd(t *testing.T) {
	entered, leave := make(chan struct{}), make(chan struct{})
	r := run(t, Config{}, func(http.ResponseWriter, *http.Request) {
		close(entered)
		<-leave
	})
	slow := r.client(t)
	go func() {
		if resp, err := slow.Get("https://" + r.addr + "/"); err == nil {
			resp.Body.Close()
		}
	}()
	<-entered
	done := make(chan error, 1)
	go func() { done <- r.stop() }()
	eventually(t, "the server ends", func() bool {
		r.s.mu.Lock()
		defer r.s.mu.Unlock()
		return r.s.ending
	})
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if conn, err := quic.DialAddr(ctx, r.addr, r.tls(), nil); err == nil {
		t.Error("a connection is made")
		conn.CloseWithError(0, "")
	}
	close(leave)
	if err := <-done; err != nil {
		t.Error(err)
	}
}

// A connection that is made just as the server ends is closed: its client does not wait for answers.
func TestConnectionsAreClosedAtTheEnd(t *testing.T) {
	for i := range 8 {
		r := run(t, Config{}, ok)
		var wg sync.WaitGroup
		for range 8 {
			wg.Go(func() {
				ctx, cancel := context.WithTimeout(t.Context(), 300*time.Millisecond)
				defer cancel()
				conn, err := quic.DialAddr(ctx, r.addr, r.tls(), nil)
				if err != nil {
					return
				}
				select {
				case <-conn.Context().Done():
				case <-time.After(3 * time.Second):
					t.Error("a connection is open when the server has ended")
					conn.CloseWithError(0, "")
				}
			})
		}
		time.Sleep(time.Duration(i) * time.Millisecond)
		if err := r.stop(); err != nil {
			t.Error(err)
		}
		wg.Wait()
	}
}

// Nothing is recorded of a connection whose server name says so, and it is served as any other.
func TestUnrecordedConnections(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	cert, pool := selfSigned(t)
	s, err := New(Config{Unrecorded: func(name string) bool { return name == "localhost" }}, rec, &tls.Config{Certificates: []tls.Certificate{cert}},
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id, _ := store.ConnIDFrom(r.Context())
			_, _ = io.WriteString(w, id)
		}))
	if err != nil {
		t.Fatal(err)
	}
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Serve(ctx, pc) }()
	defer func() { cancel(); <-done }()
	for _, name := range []string{"localhost", "other.example"} {
		tr := &http3.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: name, InsecureSkipVerify: true}}
		resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("https://" + pc.LocalAddr().String() + "/")
		if err != nil {
			t.Fatal(err)
		}
		id, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		tr.Close()
		if conns := rec.Conns(); !strings.HasPrefix(string(id), "c_") || (len(conns) > 0) != (name != "localhost") {
			t.Errorf("a connection %s to %s: recorded %+v", id, name, conns)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.flows.Len() != 0 || s.pinned.Len() != 0 {
		t.Errorf("%d first flights wait, %d are pinned", s.flows.Len(), s.pinned.Len())
	}
}

// failingOpen is a store that cannot register connections.
type failingOpen struct{ *probe.MemoryRecorder }

func (failingOpen) OpenConn(context.Context, store.Conn) error { return errors.New("store down") }

// A connection of which the store takes no record is served all the same, as over TCP: a visitor's
// deletion may come on it. It has an id, which the store does not know: so it ends with the first
// answer that would bind it.
func TestConnectionThatCannotBeRecorded(t *testing.T) {
	var handled atomic.Int64
	rec := probe.NewMemoryRecorder()
	cert, pool := selfSigned(t)
	s, err := New(Config{OnOpen: func(context.Context, string, string) { t.Error("the connection is opened") }}, failingOpen{rec}, &tls.Config{Certificates: []tls.Certificate{cert}},
		http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			if _, ok := store.ConnIDFrom(r.Context()); ok {
				handled.Add(1)
			}
		}))
	if err != nil {
		t.Fatal(err)
	}
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Serve(ctx, pc) }()
	defer func() { cancel(); <-done }()
	tr := &http3.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "localhost"}}
	defer tr.Close()
	resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("https://" + pc.LocalAddr().String() + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || handled.Load() != 1 {
		t.Errorf("status %d, handled %d times", resp.StatusCode, handled.Load())
	}
	if len(rec.Conns()) != 0 {
		t.Errorf("recorded %+v", rec.Conns())
	}
}

// OnAccept and OnClose pair up for every connection served, recorded or not: a gauge kept with
// them returns to zero. OnOpen comes only with the connections that the store records.
func TestAcceptAndClosePair(t *testing.T) {
	for _, c := range []struct {
		name       string
		rec        store.Recorder
		unrecorded func(string) bool
		opened     int64
	}{
		{"recorded", probe.NewMemoryRecorder(), nil, 3},
		{"unrecorded server name", probe.NewMemoryRecorder(), func(string) bool { return true }, 0},
		{"store refuses", failingOpen{probe.NewMemoryRecorder()}, nil, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			var accepted, opened, closed atomic.Int64
			cert, pool := selfSigned(t)
			s, err := New(Config{Unrecorded: c.unrecorded,
				OnAccept: func(string) { accepted.Add(1) },
				OnOpen:   func(context.Context, string, string) { opened.Add(1) },
				OnClose:  func(string) { closed.Add(1) }}, c.rec, &tls.Config{Certificates: []tls.Certificate{cert}},
				http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "ok") }))
			if err != nil {
				t.Fatal(err)
			}
			pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan error, 1)
			go func() { done <- s.Serve(ctx, pc) }()
			for range 3 {
				tr := &http3.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, ServerName: "localhost"}}
				resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get("https://" + pc.LocalAddr().String() + "/")
				if err != nil {
					t.Fatal(err)
				}
				io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
				tr.Close()
			}
			cancel()
			<-done // Serve returns once every connection has ended
			if accepted.Load() != 3 || closed.Load() != 3 || opened.Load() != c.opened {
				t.Errorf("OnAccept %d, OnOpen %d, OnClose %d; want 3, %d, 3", accepted.Load(), opened.Load(), closed.Load(), c.opened)
			}
		})
	}
}

// initials returns the store.CaptureQUICInitial captures of a connection: the first flight, which
// these tests look at. The settings capture has tests of its own (settings_test.go).
func initials(c probe.MemoryConn) []probe.MemoryCapture {
	var out []probe.MemoryCapture
	for _, capture := range c.Captures {
		if capture.Kind == store.CaptureQUICInitial {
			out = append(out, capture)
		}
	}
	return out
}
