package front_test

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/http2"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

type env struct {
	st    *store.Store
	svc   *ingest.Service
	addr  string
	plain string
}

func start(t *testing.T, opts ...func(*front.Config)) *env {
	t.Helper()
	st := store.New(store.NewMemoryBackend(nil), store.NewMemoryBlobs(), store.Options{})
	svc, err := ingest.New(ingest.Config{Origin: "lab", Server: contract.Build{Version: "test", BuildHash: "test"}}, st)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	mux.HandleFunc("GET /whoami", func(w http.ResponseWriter, r *http.Request) {
		id, _ := store.ConnIDFrom(r.Context())
		io.WriteString(w, r.Proto+" "+id+" tls="+map[bool]string{true: "yes", false: "no"}[r.TLS != nil])
	})
	cert, err := front.SelfSigned([]string{"127.0.0.1", "lab.example"})
	if err != nil {
		t.Fatal(err)
	}
	cfg := front.Config{
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{cert}}, Handler: mux, Recorder: st, OnOpen: svc.TrackConn, OnClose: svc.ForgetConn,
	}
	for _, o := range opts {
		o(&cfg)
	}
	srv, err := front.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	tlsLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	plainLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go srv.ServeTLS(ctx, tlsLn)
	go srv.ServePlain(ctx, plainLn)
	t.Cleanup(func() {
		cancel()
		sctx, scancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer scancel()
		srv.Shutdown(sctx)
	})
	return &env{st: st, svc: svc, addr: tlsLn.Addr().String(), plain: plainLn.Addr().String()}
}

func selfSigned(t *testing.T) tls.Certificate {
	t.Helper()
	cert, err := front.SelfSigned([]string{"127.0.0.1"})
	if err != nil {
		t.Fatal(err)
	}
	return cert
}

func get(t *testing.T, c *http.Client, url string) (*http.Response, []byte) {
	t.Helper()
	resp, err := c.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp, body
}

func connOf(t *testing.T, body []byte) ingest.ConnDerived {
	t.Helper()
	var d ingest.ConnDerived
	if err := json.Unmarshal(body, &d); err != nil {
		t.Fatalf("decode %s: %v", body, err)
	}
	return d
}

func TestHTTP2OverTLS(t *testing.T) {
	e := start(t)
	tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, ServerName: "lab.example"}, ForceAttemptHTTP2: true}
	defer tr.CloseIdleConnections()
	c := &http.Client{Transport: tr, Timeout: 10 * time.Second}

	resp, body := get(t, c, "https://"+e.addr+"/whoami")
	if resp.ProtoMajor != 2 || !strings.HasPrefix(string(body), "HTTP/2.0 c_") || !strings.HasSuffix(string(body), "tls=yes") {
		t.Fatalf("whoami = %s (%s)", body, resp.Proto)
	}
	// The second request reuses the connection: its captures are complete by now.
	resp, body = get(t, c, "https://"+e.addr+"/conn")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /conn = %d %s", resp.StatusCode, body)
	}
	d := connOf(t, body)
	if d.TLS == nil || d.TLS.ClientHello.SNIPresent != true || d.HTTP2 == nil || d.HTTP2.Headers == nil {
		t.Fatalf("captures missing: %s", body)
	}
	ja4 := d.Fingerprints["ja4"].Value
	if ja4 == nil || !strings.HasPrefix(*ja4, "t13d") || !strings.Contains(*ja4, "h2_") {
		t.Errorf("ja4 = %v", d.Fingerprints["ja4"])
	}
	if a := d.Fingerprints["akamaiH2"].Value; a == nil || !strings.HasSuffix(*a, "|a,m,p,s") {
		t.Errorf("akamai = %v (Go's client sends :authority, :method, :path, :scheme)", d.Fingerprints["akamaiH2"])
	}

	// POST /session over HTTP/2 sets a Secure cookie and binds the connection to the session.
	req, _ := http.NewRequest(http.MethodPost, "https://"+e.addr+"/session", nil)
	sresp, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	var sess ingest.SessionResponse
	json.NewDecoder(sresp.Body).Decode(&sess)
	sresp.Body.Close()
	if !strings.Contains(sresp.Header.Get("Set-Cookie"), "Secure") {
		t.Errorf("cookie = %q", sresp.Header.Get("Set-Cookie"))
	}
	conns, err := e.st.SessionConns(context.Background(), sess.SID)
	if err != nil || len(conns) != 1 || conns[0].Listener != "tls" {
		t.Errorf("session connections = %+v, %v", conns, err)
	}
}

func TestHTTP1OverTLS(t *testing.T) {
	e := start(t)
	tr := &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"http/1.1"}},
		TLSNextProto:    map[string]func(string, *tls.Conn) http.RoundTripper{}, // no HTTP/2
	}
	defer tr.CloseIdleConnections()
	c := &http.Client{Transport: tr, Timeout: 10 * time.Second}
	resp, body := get(t, c, "https://"+e.addr+"/whoami")
	if resp.ProtoMajor != 1 || !strings.HasSuffix(string(body), "tls=yes") {
		t.Fatalf("whoami = %s (%s)", body, resp.Proto)
	}
	_, body = get(t, c, "https://"+e.addr+"/conn")
	d := connOf(t, body)
	if d.HTTP1 == nil || d.HTTP1.Target != "/whoami" || d.HTTP1.Headers[0].Name != "Host" || d.TLS == nil {
		t.Fatalf("http1 capture = %s", body)
	}
	if d.TLS.ClientHello.ALPN[0] != "http/1.1" {
		t.Errorf("alpn = %v", d.TLS.ClientHello.ALPN)
	}
}

func TestPlainListener(t *testing.T) {
	e := start(t)
	resp, body := get(t, &http.Client{Timeout: 10 * time.Second}, "http://"+e.plain+"/conn")
	if resp.StatusCode != http.StatusOK || resp.ProtoMajor != 1 {
		t.Fatalf("plain HTTP/1.1 = %d %s", resp.StatusCode, body)
	}
	// The first request on the connection is /conn itself: its head was captured first.
	if d := connOf(t, body); d.HTTP1 == nil || d.HTTP1.Target != "/conn" || d.TLS != nil {
		t.Errorf("plain capture = %s", body)
	}

	h2c := &http2.Transport{AllowHTTP: true, DialTLSContext: func(ctx context.Context, network, addr string, _ *tls.Config) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, addr)
	}}
	defer h2c.CloseIdleConnections()
	resp, body = get(t, &http.Client{Transport: h2c, Timeout: 10 * time.Second}, "http://"+e.plain+"/conn")
	if resp.ProtoMajor != 2 {
		t.Fatalf("h2c = %s", resp.Proto)
	}
	d := connOf(t, body)
	if d.HTTP2 == nil || d.Fingerprints["akamaiH2"].Value == nil {
		t.Errorf("h2c capture = %s", body)
	}
}

func TestNonTLSOnTLSPortIsRecorded(t *testing.T) {
	e := start(t)
	c, err := net.Dial("tcp", e.addr)
	if err != nil {
		t.Fatal(err)
	}
	c.Write([]byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"))
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	io.ReadAll(c) // crypto/tls answers with an alert and the server closes
	c.Close()
}

type fakeIntel struct{}

func (fakeIntel) Lookup(addr netip.Addr) (ipintel.Result, error) {
	res := ipintel.Basic(addr)
	asn := uint32(64496)
	res.ASN = &asn
	return res, nil
}

func TestIPIntelIsRecorded(t *testing.T) {
	e := start(t, func(c *front.Config) { c.IPIntel = fakeIntel{} })
	resp, body := get(t, &http.Client{Timeout: 10 * time.Second}, "http://"+e.plain+"/whoami")
	fields := strings.Fields(string(body))
	if resp.StatusCode != http.StatusOK || len(fields) != 3 {
		t.Fatalf("whoami = %d %s", resp.StatusCode, body)
	}
	rec, ok, err := e.st.ConnRecord(context.Background(), fields[1])
	if err != nil || !ok {
		t.Fatalf("connection record: %v %v", ok, err)
	}
	i := slices.IndexFunc(rec.Observations, func(o store.Observation) bool { return o.Kind == ipintel.Kind })
	if i < 0 {
		t.Fatalf("no lookup recorded: %+v", rec.Observations)
	}
	var res ipintel.Result
	if err := json.Unmarshal(rec.Observations[i].Data, &res); err != nil {
		t.Fatal(err)
	}
	if res.IP != "127.0.0.1" || res.Prefix != "127.0.0.0/24" || res.ASN == nil || *res.ASN != 64496 || rec.Observations[i].Signal != ipintel.Signal {
		t.Errorf("lookup = %+v", res)
	}
}

// A connection that is not admitted is closed before anything of it is recorded, and each that is
// admitted ends once, however it was served.
func TestConnectionsAreAdmitted(t *testing.T) {
	var open, done, captured, recorded atomic.Int64
	var refuse, keep atomic.Bool
	keep.Store(true)
	e := start(t, func(c *front.Config) {
		c.Admit = func(remote string) (func(), bool) {
			if !strings.HasPrefix(remote, "127.0.0.1:") {
				t.Errorf("a connection from %q", remote)
			}
			if refuse.Load() {
				return nil, false
			}
			open.Add(1)
			return func() { done.Add(1) }, true
		}
		c.AdmitCapture = func(_ context.Context, connID, remote string, n int) bool {
			if !strings.HasPrefix(connID, "c_") || !strings.HasPrefix(remote, "127.0.0.1:") || n <= 0 {
				t.Errorf("a capture of %d bytes of %q from %q", n, connID, remote)
			}
			captured.Add(1)
			return keep.Load()
		}
		onOpen := c.OnOpen
		c.OnOpen = func(id string) { recorded.Add(1); onOpen(id) }
	})
	serve := func(url string, tr http.RoundTripper, idle func()) {
		t.Helper()
		before := captured.Load()
		if resp, body := get(t, &http.Client{Transport: tr, Timeout: 10 * time.Second}, url); resp.StatusCode != http.StatusOK {
			t.Errorf("%s = %d %s", url, resp.StatusCode, body)
		}
		idle()
		if captured.Load() == before {
			t.Errorf("%s left no capture", url)
		}
	}
	h2 := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true}
	serve("https://"+e.addr+"/whoami", h2, h2.CloseIdleConnections)
	h1 := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"http/1.1"}},
		TLSNextProto: map[string]func(string, *tls.Conn) http.RoundTripper{}}
	serve("https://"+e.addr+"/whoami", h1, h1.CloseIdleConnections)
	plain := &http.Transport{}
	serve("http://"+e.plain+"/whoami", plain, plain.CloseIdleConnections)
	c, err := net.Dial("tcp", e.addr) // no TLS
	if err != nil {
		t.Fatal(err)
	}
	c.Write([]byte("GET / HTTP/1.1\r\nHost: x\r\n\r\n"))
	io.Copy(io.Discard, c)
	c.Close()
	for deadline := time.Now().Add(5 * time.Second); done.Load() != 4 && time.Now().Before(deadline); time.Sleep(time.Millisecond) {
	}
	if open.Load() != 4 || done.Load() != 4 || recorded.Load() != 4 {
		t.Errorf("%d connections, %d recorded, %d ended", open.Load(), recorded.Load(), done.Load())
	}
	// A connection whose captures are not stored is served all the same.
	keep.Store(false)
	h2 = &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true}
	serve("https://"+e.addr+"/whoami", h2, func() {})
	_, body := get(t, &http.Client{Transport: h2, Timeout: 10 * time.Second}, "https://"+e.addr+"/conn")
	if d := connOf(t, body); d.ConnID == "" || d.TLS != nil || d.HTTP2 != nil {
		t.Errorf("captures are stored: %s", body)
	}
	h2.CloseIdleConnections()
	for deadline := time.Now().Add(5 * time.Second); done.Load() != 5 && time.Now().Before(deadline); time.Sleep(time.Millisecond) {
	}
	refuse.Store(true)
	for _, addr := range []string{e.addr, e.plain} {
		c, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		c.SetDeadline(time.Now().Add(5 * time.Second))
		c.Write([]byte("GET /whoami HTTP/1.1\r\nHost: x\r\n\r\n"))
		if n, _ := io.Copy(io.Discard, c); n != 0 {
			t.Errorf("one that is refused is answered %d bytes", n)
		}
		c.Close()
	}
	if recorded.Load() != 5 || done.Load() != 5 {
		t.Errorf("%d recorded, %d ended after the refusals", recorded.Load(), done.Load())
	}
}

// Nothing is recorded of a connection whose server name says so, and it is served as any other.
func TestUnrecordedConnections(t *testing.T) {
	var opened, captured atomic.Int64
	e := start(t, func(c *front.Config) {
		c.Unrecorded = func(name string) bool { return name == "lab.example" }
		c.IPIntel = fakeIntel{}
		onOpen := c.OnOpen
		c.OnOpen = func(id string) { opened.Add(1); onOpen(id) }
		c.AdmitCapture = func(context.Context, string, string, int) bool { captured.Add(1); return true }
	})
	for _, proto := range []string{"h2", "http/1.1"} {
		for _, name := range []string{"lab.example", "other.example", ""} {
			before := captured.Load()
			tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, ServerName: name, NextProtos: []string{proto}}, ForceAttemptHTTP2: proto == "h2"}
			resp, body := get(t, &http.Client{Transport: tr, Timeout: 10 * time.Second}, "https://"+e.addr+"/whoami")
			fields := strings.Fields(string(body))
			tr.CloseIdleConnections()
			if resp.StatusCode != http.StatusOK || len(fields) != 3 || !strings.HasPrefix(fields[1], "c_") {
				t.Fatalf("%s to %q: %d %s", proto, name, resp.StatusCode, body)
			}
			rec, ok, err := e.st.ConnRecord(context.Background(), fields[1])
			if want := name != "lab.example"; err != nil || ok != want || (captured.Load() > before) != want || (len(rec.Observations) > 0) != want {
				t.Errorf("%s to %q is recorded: %v, %v, %+v", proto, name, ok, err, rec)
			}
		}
	}
	if opened.Load() != 6 {
		t.Errorf("%d connections", opened.Load())
	}
}

// failingOpen is a store that takes no record of a connection.
type failingOpen struct{ store.Recorder }

func (failingOpen) OpenConn(context.Context, store.Conn) error { return errors.New("store full") }

// A connection of which the store takes no record is served all the same: a visitor's deletion may
// come on it. Nothing else of it is recorded.
func TestConnectionsThatCannotBeRecorded(t *testing.T) {
	var captured atomic.Int64
	e := start(t, func(c *front.Config) {
		c.Recorder = failingOpen{c.Recorder}
		c.IPIntel = fakeIntel{}
		c.AdmitCapture = func(context.Context, string, string, int) bool { captured.Add(1); return true }
	})
	tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true}
	defer tr.CloseIdleConnections()
	for _, url := range []string{"https://" + e.addr, "http://" + e.plain} {
		resp, body := get(t, &http.Client{Transport: tr, Timeout: 10 * time.Second}, url+"/whoami")
		fields := strings.Fields(string(body))
		if resp.StatusCode != http.StatusOK || len(fields) != 3 {
			t.Fatalf("%s: %d %s", url, resp.StatusCode, body)
		}
		if rec, ok, err := e.st.ConnRecord(context.Background(), fields[1]); ok || err != nil || captured.Load() != 0 {
			t.Errorf("%s is recorded: %+v, %v", url, rec, err)
		}
	}
}

// A shutdown ends the connections without a request, over both protocols, and does not wait until
// they are idle for long enough.
func TestShutdownEndsIdleConnections(t *testing.T) {
	srv, err := front.New(front.Config{
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{selfSigned(t)}},
		Handler:   http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, r.Proto) }),
		Recorder:  store.New(store.NewMemoryBackend(nil), store.NewMemoryBlobs(), store.Options{}),
	})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	go srv.ServeTLS(ctx, ln)
	for i, tr := range []*http.Transport{
		{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true},
		{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"http/1.1"}}, TLSNextProto: map[string]func(string, *tls.Conn) http.RoundTripper{}},
	} {
		defer tr.CloseIdleConnections()
		if resp, _ := get(t, &http.Client{Transport: tr, Timeout: 10 * time.Second}, "https://"+ln.Addr().String()+"/"); resp.ProtoMajor != 2-i {
			t.Fatalf("protocol %s", resp.Proto)
		}
	}
	cancel()
	sctx, scancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer scancel()
	start := time.Now()
	if err := srv.Shutdown(sctx); err != nil {
		t.Fatalf("after %v: %v", time.Since(start), err)
	}
	t.Logf("shut down in %v", time.Since(start))
}

// exhausted is a listener that has no file for its first connections.
type exhausted struct {
	net.Listener
	left atomic.Int64
}

func (l *exhausted) Accept() (net.Conn, error) {
	if l.left.Add(-1) >= 0 {
		return nil, &net.OpError{Op: "accept", Net: "tcp", Err: os.NewSyscallError("accept4", syscall.EMFILE)}
	}
	return l.Listener.Accept()
}

// A process that runs out of files for a moment, as in a flood, goes on accepting after it: the
// end of a listener ends the server.
func TestAcceptOutlivesAFlood(t *testing.T) {
	srv, err := front.New(front.Config{
		TLSConfig: &tls.Config{Certificates: []tls.Certificate{selfSigned(t)}},
		Handler:   http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "ok") }),
		Recorder:  store.New(store.NewMemoryBackend(nil), store.NewMemoryBlobs(), store.Options{}),
	})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ex := &exhausted{Listener: ln}
	ex.left.Store(3)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.ServeTLS(ctx, ex) }()
	tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true}
	defer tr.CloseIdleConnections()
	if resp, _ := get(t, &http.Client{Transport: tr, Timeout: 10 * time.Second}, "https://"+ln.Addr().String()+"/"); resp.StatusCode != http.StatusOK {
		t.Errorf("status %d", resp.StatusCode)
	}
	cancel()
	if err := <-done; err != nil {
		t.Errorf("ServeTLS = %v", err)
	}
	sctx, scancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer scancel()
	srv.Shutdown(sctx)
}

// What bounds a request over HTTP/1.1 bounds one over HTTP/2: a head over 64 KiB is refused.
func TestLimitsHoldOverHTTP2(t *testing.T) {
	e := start(t)
	tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true}
	defer tr.CloseIdleConnections()
	req, _ := http.NewRequest(http.MethodGet, "https://"+e.addr+"/whoami", nil)
	for i := range 20 {
		req.Header.Set("X-Fill-"+string(rune('a'+i)), strings.Repeat("x", 6<<10))
	}
	resp, err := (&http.Client{Transport: tr, Timeout: 10 * time.Second}).Do(req)
	if err == nil {
		resp.Body.Close()
		if resp.StatusCode != http.StatusRequestHeaderFieldsTooLarge {
			t.Errorf("a head of 120 KiB: %d", resp.StatusCode)
		}
	}
}

// A connection without a request is closed, over both protocols.
func TestIdleConnectionsAreClosed(t *testing.T) {
	var open, done atomic.Int64
	e := start(t, func(c *front.Config) {
		c.IdleTimeout = 50 * time.Millisecond
		c.Admit = func(string) (func(), bool) {
			open.Add(1)
			return func() { done.Add(1) }, true
		}
	})
	for i, tr := range []*http.Transport{
		{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}, ForceAttemptHTTP2: true},
		{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"http/1.1"}}, TLSNextProto: map[string]func(string, *tls.Conn) http.RoundTripper{}},
	} {
		defer tr.CloseIdleConnections()
		if resp, _ := get(t, &http.Client{Transport: tr, Timeout: 10 * time.Second}, "https://"+e.addr+"/whoami"); resp.ProtoMajor != 2-i {
			t.Fatalf("protocol %s", resp.Proto)
		}
	}
	for deadline := time.Now().Add(10 * time.Second); done.Load() != 2 && time.Now().Before(deadline); time.Sleep(time.Millisecond) {
	}
	if open.Load() != 2 || done.Load() != 2 {
		t.Errorf("%d of %d connections were closed", done.Load(), open.Load())
	}
}
