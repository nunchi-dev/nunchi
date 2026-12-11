// Package front is the capture front server of nunchi-server. It terminates TCP and TLS itself so
// that every connection's raw evidence is recorded before the application sees it: the TCP SYN
// (syncap), the ClientHello (tlscap), the TLS handshake outcome and round trip, TCP_INFO (rtt),
// and the first bytes of the decrypted stream (h2cap for HTTP/2, h1cap for HTTP/1.x). It then
// serves the application handler over HTTP/2 or HTTP/1.1 by ALPN.
//
// ServeConn handles one connection and accepts any net.Conn, so the replay harness (track W6) can
// drive the same pipeline with connections rebuilt from packet captures.
package front

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/net/http2"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/rtt"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/syncap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
)

// SYNSource finds the SYN packets of an accepted connection (syncap.Capturer).
type SYNSource interface {
	Lookup(ctx context.Context, remote, local netip.AddrPort) []syncap.Packet
}

// IPIntel answers what the configured IP intelligence sources say about a client address
// (ipintel.Resolver). Replay supplies the lookups recorded in network/ip-intel.jsonl instead.
type IPIntel interface {
	Lookup(addr netip.Addr) (ipintel.Result, error)
}

// Config configures a Server.
type Config struct {
	// TLSConfig holds the certificates; the server sets NextProtos to h2 and http/1.1.
	TLSConfig *tls.Config
	// Handler serves every request (the ingest API and module routes).
	Handler http.Handler
	// Recorder receives the captures.
	Recorder store.Recorder
	// SYN is optional; without it no SYN is recorded.
	SYN SYNSource
	// IPIntel is optional; without it net.ip.intel holds only the fields of the address itself.
	IPIntel IPIntel
	// OnOpen and OnClose are called with the id of every accepted connection, once when it opens
	// and once when it is finished (ingest.Service.TrackConn and ForgetConn). A request may outlive
	// its connection, so one may still be answered after OnClose.
	OnOpen  func(connID string)
	OnClose func(connID string)
	// Admit, when set, is called with the remote address of each connection that a listener
	// accepts. One that it refuses is closed before anything of it is read or recorded; done is
	// called when one that it admits is closed. The accept loop, which every client shares,
	// waits for it, so it must not block.
	Admit func(remote string) (done func(), ok bool)
	// AdmitCapture, when set, is called before a capture of n bytes of a connection is stored, and
	// reports whether it is. The connection goes on either way.
	AdmitCapture func(ctx context.Context, connID, remote string, n int) bool
	// Unrecorded, when set, is called with the server name of each TLS connection, "" without one,
	// and reports whether nothing of it is recorded. It is served all the same.
	Unrecorded func(serverName string) bool

	MaxClientHello   int
	MaxH2Capture     int
	MaxH1Head        int
	HandshakeTimeout time.Duration // default 10 s
	SYNWait          time.Duration // default 200 ms
	// IdleTimeout is how long a connection stays open without a request, 30 s by default. A
	// browser keeps the one or two of a visit until then, also when its page is closed, and they
	// count among the open connections of its network (Admit).
	IdleTimeout time.Duration
	Logger      *slog.Logger
}

// Server is the capture front server.
type Server struct {
	cfg  Config
	h1   *http.Server
	h2   *http2.Server
	h1ln *connListener

	mu       sync.Mutex
	shutdown bool
	conns    sync.WaitGroup
}

type ctxKey int

const tlsStateKey ctxKey = iota

// New returns a Server. Call Close or Shutdown to stop its HTTP/1.1 dispatcher.
func New(cfg Config) (*Server, error) {
	if cfg.Handler == nil || cfg.Recorder == nil {
		return nil, errors.New("front: Handler and Recorder are required")
	}
	if cfg.HandshakeTimeout <= 0 {
		cfg.HandshakeTimeout = 10 * time.Second
	}
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = 30 * time.Second
	}
	if cfg.SYNWait <= 0 {
		cfg.SYNWait = 200 * time.Millisecond
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.New(slog.DiscardHandler)
	}
	if cfg.TLSConfig != nil {
		cfg.TLSConfig = cfg.TLSConfig.Clone()
		cfg.TLSConfig.NextProtos = []string{"h2", "http/1.1"}
	}
	s := &Server{cfg: cfg, h1ln: newConnListener()}
	s.h1 = &http.Server{
		Handler:           withTLSState(cfg.Handler),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       cfg.IdleTimeout,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          slog.NewLogLogger(cfg.Logger.Handler(), slog.LevelDebug),
		ConnContext: func(ctx context.Context, c net.Conn) context.Context {
			if ic, ok := c.(*idConn); ok {
				ctx = store.WithConnID(ctx, ic.id)
				if ic.state != nil {
					ctx = context.WithValue(ctx, tlsStateKey, ic.state)
				}
			}
			return ctx
		},
	}
	// The upload buffers are what a connection may send that no handler reads.
	s.h2 = &http2.Server{IdleTimeout: cfg.IdleTimeout, MaxConcurrentStreams: 100, MaxUploadBufferPerConnection: 256 << 10, MaxUploadBufferPerStream: 256 << 10}
	if err := http2.ConfigureServer(s.h1, s.h2); err != nil { // graceful shutdown reaches HTTP/2 conns
		return nil, err
	}
	go s.h1.Serve(s.h1ln)
	return s, nil
}

// withTLSState restores r.TLS for HTTP/1.1 requests, which net/http serves on a wrapped
// connection it does not recognise as TLS.
func withTLSState(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil {
			if st, ok := r.Context().Value(tlsStateKey).(*tls.ConnectionState); ok {
				r.TLS = st
			}
		}
		next.ServeHTTP(w, r)
	})
}

// ServeTLS accepts connections from ln and serves them over TLS until ctx is done.
func (s *Server) ServeTLS(ctx context.Context, ln net.Listener) error {
	if s.cfg.TLSConfig == nil {
		return errors.New("front: ServeTLS needs a TLSConfig")
	}
	return s.serve(ctx, ln, true)
}

// ServePlain accepts cleartext connections (HTTP/1.1, or HTTP/2 with prior knowledge). It is
// meant for labs and replay: browsers do not speak HTTP/2 without TLS.
func (s *Server) ServePlain(ctx context.Context, ln net.Listener) error {
	return s.serve(ctx, ln, false)
}

func (s *Server) serve(ctx context.Context, ln net.Listener, useTLS bool) error {
	stop := context.AfterFunc(ctx, func() { ln.Close() })
	defer stop()
	var delay time.Duration
	for {
		c, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, net.ErrClosed) {
				return nil
			}
			var ne net.Error
			if errors.As(err, &ne) && (ne.Timeout() || ne.Temporary()) { //nolint:staticcheck // as net/http asks
				// Among others, the process has no file left: it must outlive the flood that does that.
				delay = min(max(2*delay, 5*time.Millisecond), time.Second)
				s.cfg.Logger.Warn("accept", "err", err, "retry", delay)
				time.Sleep(delay)
				continue
			}
			return err
		}
		delay = 0
		if s.cfg.Admit != nil {
			done, ok := s.cfg.Admit(c.RemoteAddr().String())
			if !ok {
				c.Close()
				continue
			}
			c = &admittedConn{Conn: c, done: sync.OnceFunc(done)}
		}
		s.mu.Lock()
		if s.shutdown {
			s.mu.Unlock()
			c.Close()
			return nil
		}
		s.conns.Add(1)
		s.mu.Unlock()
		go func() {
			defer s.conns.Done()
			s.ServeConn(ctx, c, useTLS)
		}()
	}
}

// admittedConn calls done when it is closed.
type admittedConn struct {
	net.Conn
	done func()
}

func (c *admittedConn) Close() error {
	defer c.done()
	return c.Conn.Close()
}

// SyscallConn lets rtt.Read ask the kernel about the connection.
func (c *admittedConn) SyscallConn() (syscall.RawConn, error) {
	if sc, ok := c.Conn.(syscall.Conn); ok {
		return sc.SyscallConn()
	}
	return nil, rtt.ErrUnsupported
}

// ServeConn records and serves one connection; it returns when the connection is handed to the
// HTTP/1.1 dispatcher or the HTTP/2 server has finished with it.
//
// A connection is also served when the store takes no record of it. It cannot be bound to a
// session then, and ends with the first answer that would need it to be (ingest). But a visitor
// whose deletion comes on it gets it, even from a store that has no room for anything else.
func (s *Server) ServeConn(ctx context.Context, c net.Conn, useTLS bool) {
	log := s.cfg.Logger
	id := store.NewID("c")
	listener := "plain"
	if useTLS {
		listener = "tls"
	}
	meta := store.Conn{ID: id, Transport: "tcp", Listener: listener, Local: c.LocalAddr().String(), Remote: c.RemoteAddr().String(), AcceptedAt: time.Now().UTC()}
	if s.cfg.OnOpen != nil {
		s.cfg.OnOpen(id)
	}
	handedOff := false
	defer func() {
		if !handedOff {
			c.Close()
			if s.cfg.OnClose != nil {
				s.cfg.OnClose(id)
			}
		}
	}()
	syn := s.lookupSYN(ctx, c)
	rid := "" // the id that the connection is recorded under, once it is
	record := func() {
		if err := s.cfg.Recorder.OpenConn(ctx, meta); err != nil {
			log.Error("open connection", "err", err)
			return
		}
		rid = id
		s.RecordIPIntel(ctx, rid, c.RemoteAddr().String())
		for _, p := range syn {
			if err := s.addCapture(ctx, c, rid, store.CaptureSYN, p.Data, map[string]any{"linkType": "raw-ip", "at": p.At}); err != nil {
				log.Error("store SYN", "conn", rid, "err", err)
			}
		}
	}
	recorded := func(serverName string) bool { return s.cfg.Unrecorded == nil || !s.cfg.Unrecorded(serverName) }

	c.SetDeadline(time.Now().Add(s.cfg.HandshakeTimeout))
	var conn net.Conn = c
	var state *tls.ConnectionState
	if !useTLS {
		record()
	} else {
		capture, replay, err := tlscap.Peek(c, s.cfg.MaxClientHello)
		if err == nil {
			var name string
			if ch, err := tlscap.ParseClientHello(capture.Message); err == nil {
				name = ch.ServerName
			}
			if recorded(name) {
				record()
				meta := map[string]any{"records": capture.Records}
				if capture.RecordsOmitted > 0 {
					meta["recordsOmitted"] = capture.RecordsOmitted
				}
				if err := s.addCapture(ctx, c, rid, store.CaptureTLSClientHello, capture.Message, meta); err != nil {
					log.Error("store ClientHello", "conn", rid, "err", err)
				}
			}
		}
		start := time.Now()
		tc := tls.Server(replay, s.cfg.TLSConfig)
		herr := tc.HandshakeContext(ctx)
		st := tc.ConnectionState()
		if err != nil && recorded(st.ServerName) {
			// The parser gave up, but crypto/tls may still serve the client: keep what was read, so
			// the connection is never served without its raw ClientHello bytes.
			record()
			s.observe(ctx, rid, store.ObservationTLS, "net.tls.clienthello", map[string]any{"error": "clienthello: " + err.Error(), "bytes": len(capture.Wire)})
			if len(capture.Wire) > 0 && !errors.Is(err, tlscap.ErrNotTLS) {
				wire := capture.Wire[:min(len(capture.Wire), store.MaxTLSRecords)]
				meta := map[string]any{"error": err.Error(), "bytes": len(capture.Wire), "truncated": len(wire) < len(capture.Wire)}
				if err := s.addCapture(ctx, c, rid, store.CaptureTLSRecords, wire, meta); err != nil {
					log.Error("store TLS records", "conn", rid, "err", err)
				}
			}
		}
		if herr != nil {
			s.observe(ctx, rid, store.ObservationTLS, "net.tls.clienthello", map[string]any{"error": "handshake: " + herr.Error()})
			return
		}
		state = &st
		s.observe(ctx, rid, store.ObservationTLS, "net.tls.resumption", map[string]any{
			"version": st.Version, "cipherSuite": st.CipherSuite, "alpn": st.NegotiatedProtocol,
			"serverName": st.ServerName, "resumed": st.DidResume, "echAccepted": st.ECHAccepted,
			"handshakeUs": time.Since(start).Microseconds(),
		})
		conn = tc
	}
	if info, err := rtt.Read(c); err == nil {
		s.observe(ctx, rid, store.ObservationRTT, "net.rtt", info)
	} else if !errors.Is(err, rtt.ErrUnsupported) {
		log.Debug("tcp_info", "conn", id, "err", err)
	}

	proto := ""
	if state != nil {
		proto = state.NegotiatedProtocol
	} else {
		// Cleartext: HTTP/2 with prior knowledge starts with the client preface.
		prefix, err := peekPreface(c)
		if err != nil && len(prefix) == 0 {
			return
		}
		conn = tlscap.NewReplayConn(c, prefix)
		if string(prefix) == h2cap.ClientPreface {
			proto = "h2"
		}
	}
	c.SetDeadline(time.Time{})

	connCtx := store.WithConnID(ctx, id)
	if proto == "h2" {
		wrapped := h2cap.Wrap(conn, s.cfg.MaxH2Capture, h1cap.DefaultPolicy, func(raw []byte, status h2cap.Status, report h1cap.Report, dropped int) {
			s.storeCapture(ctx, c, rid, store.CaptureHTTP2Preface, raw, captureMeta(string(status), report, dropped))
		})
		handedOff = true
		s.h2.ServeConn(wrapped, &http2.ServeConnOpts{Context: connCtx, BaseConfig: h2BaseConfig(s.h1), Handler: &h2Conn{next: s.cfg.Handler, close: wrapped.Close}})
		wrapped.Close()
		if s.cfg.OnClose != nil {
			s.cfg.OnClose(id)
		}
		return
	}
	wrapped := h1cap.Wrap(conn, s.cfg.MaxH1Head, h1cap.DefaultPolicy, func(raw []byte, status h1cap.Status, report h1cap.Report) {
		s.storeCapture(ctx, c, rid, store.CaptureHTTP1Request, raw, captureMeta(string(status), report, 0))
	})
	handedOff = true
	s.h1ln.push(&idConn{Conn: wrapped, id: id, state: state, onClose: s.cfg.OnClose})
}

// captureMeta is the meta of an HTTP capture: why it ended, and what the capture package replaced
// (credentials, h1cap.DefaultPolicy) or dropped (an HTTP/2 header block it could not decode) so
// that no live credential is stored. The report lists at most h1cap.MaxRedacted values;
// redactedOmitted counts the others, so a cut list is told from a complete one.
func captureMeta(status string, report h1cap.Report, dropped int) map[string]any {
	meta := map[string]any{"status": status}
	if len(report.Redacted) > 0 {
		meta["redacted"] = report.Redacted
	}
	if report.Omitted.Values > 0 {
		meta["redactedOmitted"] = report.Omitted
	}
	if dropped > 0 {
		meta["dropped"] = dropped
	}
	return meta
}

// storeCapture records a stream capture synchronously, from the reading goroutine, so it is stored
// before the request it belongs to reaches the handler.
func (s *Server) storeCapture(ctx context.Context, c net.Conn, id, kind string, raw []byte, meta map[string]any) {
	if len(raw) == 0 {
		return
	}
	if err := s.addCapture(context.WithoutCancel(ctx), c, id, kind, raw, meta); err != nil {
		s.cfg.Logger.Error("store capture", "conn", id, "kind", kind, "err", err)
	}
}

// addCapture records a capture of a connection. It does nothing without an id, nor does observe:
// the connection is not recorded.
func (s *Server) addCapture(ctx context.Context, c net.Conn, id, kind string, content []byte, meta any) error {
	if id == "" {
		return nil
	}
	if admit := s.cfg.AdmitCapture; admit != nil && !admit(ctx, id, c.RemoteAddr().String(), len(content)) {
		return nil
	}
	_, err := s.cfg.Recorder.AddCapture(ctx, id, kind, "application/octet-stream", content, meta)
	return err
}

func (s *Server) observe(ctx context.Context, id, kind, signal string, data any) {
	if id == "" {
		return
	}
	raw, err := marshal(data)
	if err == nil {
		err = s.cfg.Recorder.ObserveConn(ctx, id, store.Observation{Kind: kind, Signal: signal, Data: raw})
	}
	if err != nil {
		s.cfg.Logger.Error("observe connection", "conn", id, "kind", kind, "err", err)
	}
}

// RecordIPIntel records what the IP intelligence sources say about the remote address of a
// connection: one of this server, or an HTTP/3 one, which is accepted elsewhere (quiccap).
func (s *Server) RecordIPIntel(ctx context.Context, id, remote string) {
	if s.cfg.IPIntel == nil {
		return
	}
	addr, err := netip.ParseAddrPort(remote)
	if err != nil {
		return
	}
	res, err := s.cfg.IPIntel.Lookup(addr.Addr())
	if err != nil {
		s.cfg.Logger.Warn("ip intelligence lookup", "conn", id, "err", err)
	}
	s.observe(ctx, id, ipintel.Kind, ipintel.Signal, res)
}

// lookupSYN returns the connection's SYN packets (retransmissions included).
func (s *Server) lookupSYN(ctx context.Context, c net.Conn) []syncap.Packet {
	if s.cfg.SYN == nil {
		return nil
	}
	remote, rok := c.RemoteAddr().(*net.TCPAddr)
	local, lok := c.LocalAddr().(*net.TCPAddr)
	if !rok || !lok {
		return nil
	}
	lctx, cancel := context.WithTimeout(ctx, s.cfg.SYNWait)
	defer cancel()
	return s.cfg.SYN.Lookup(lctx, remote.AddrPort(), local.AddrPort())
}

// peekPreface reads until the bytes either equal the HTTP/2 client preface or stop matching it,
// so an HTTP/1.1 client that sends a short request is never kept waiting.
func peekPreface(c net.Conn) ([]byte, error) {
	buf := make([]byte, 0, len(h2cap.ClientPreface))
	tmp := make([]byte, len(h2cap.ClientPreface))
	for len(buf) < len(h2cap.ClientPreface) {
		n, err := c.Read(tmp[:len(h2cap.ClientPreface)-len(buf)])
		buf = append(buf, tmp[:n]...)
		if !strings.HasPrefix(h2cap.ClientPreface, string(buf)) || err != nil {
			return buf, err
		}
	}
	return buf, nil
}

// Shutdown stops accepting connections and gracefully closes HTTP/1.1 and HTTP/2 connections.
func (s *Server) Shutdown(ctx context.Context) error {
	s.mu.Lock()
	s.shutdown = true
	s.mu.Unlock()
	err := s.h1.Shutdown(ctx)
	done := make(chan struct{})
	go func() { s.conns.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
		return errors.Join(err, ctx.Err())
	}
	return err
}

// idConn carries the connection id and TLS state to the HTTP/1.1 server's ConnContext.
type idConn struct {
	net.Conn
	id      string
	state   *tls.ConnectionState
	onClose func(string)
	once    sync.Once
}

func (c *idConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(func() {
		if c.onClose != nil {
			c.onClose(c.id)
		}
	})
	return err
}

// connListener feeds prepared connections to http.Server.Serve.
type connListener struct {
	ch     chan net.Conn
	closed chan struct{}
	once   sync.Once
}

func newConnListener() *connListener {
	return &connListener{ch: make(chan net.Conn), closed: make(chan struct{})}
}

func (l *connListener) push(c net.Conn) {
	select {
	case l.ch <- c:
	case <-l.closed:
		c.Close()
	}
}

func (l *connListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ch:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *connListener) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *connListener) Addr() net.Addr { return &net.TCPAddr{} }

func marshal(v any) ([]byte, error) {
	var b bytes.Buffer
	if err := jsonEncode(&b, v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(b.Bytes(), "\n"), nil
}
