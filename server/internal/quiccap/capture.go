package quiccap

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"weak"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Limits that keep the capture cheap under load or attack.
const (
	minInitialDatagram = 1200 // RFC 9000, section 14.1: smaller client Initials are dropped
	maxFlowDatagrams   = 8
	// maxHello bounds the ClientHello of a flight: more than its datagrams, of at most 1,452 bytes
	// each (quic-go's buffer), can carry.
	maxHello = 12 << 10
	// maxMetaBytes bounds the JSON form of a connection's Initial meta (see Initial.bounded).
	maxMetaBytes = 32 << 10
	// connIDLen is the length of the connection IDs that the server chooses, which a client's
	// short-header packets carry (settings.go).
	connIDLen = 4
)

// What one connection may take, as the capture front server's connections over TCP (package
// front): a hundred requests at a time, whose heads come within 10 s and take 64 KiB, and 256 KiB
// that no handler has read yet.
const (
	maxStreams        = 100
	maxUniStreams     = 16 // control, two for QPACK, and what a client greases with
	maxUnread         = 256 << 10
	maxHeaderBytes    = 64 << 10
	readHeaderTimeout = 10 * time.Second
	// shutdownGrace is how long Serve waits for the requests under way when it ends.
	shutdownGrace = 5 * time.Second
	// lastAnswer is how long the last answer on a connection may be on its way once its handler has
	// returned: what has not arrived when the connection is closed never does.
	lastAnswer = time.Second
)

// DefaultMaxPerNetwork is how many handshake datagrams (long-header packets) of one client
// network, an IPv4 /24 or an IPv6 /48, are looked at in a minute: each costs a key derivation
// and a decryption before its source is proven. A connection sends about six, and the clients of
// a network past its share stay on TCP.
const DefaultMaxPerNetwork = 12_000

// MediaType of the capture content: the reassembled ClientHello handshake message, the same
// bytes store.CaptureTLSClientHello holds for TCP.
const MediaType = "application/octet-stream"

// Packet describes one long-header packet of the client's first flight.
type Packet struct {
	// Datagram is the index of the datagram (in Initial.Datagrams) that carried the packet.
	Datagram int    `json:"datagram"`
	Type     string `json:"type"`
	// Length is the size of the whole packet in bytes.
	Length       int     `json:"length"`
	PacketNumber *uint64 `json:"pn,omitempty"`
	PNLength     int     `json:"pnLength,omitempty"`
	DCID         string  `json:"dcid"`
	SCID         string  `json:"scid"`
	TokenLength  int     `json:"tokenLength"`
	Frames       []Frame `json:"frames,omitempty"`
}

// Initial describes the client's first flight of one QUIC connection: the meta of its
// store.CaptureQUICInitial capture, whose content is the reassembled ClientHello.
type Initial struct {
	Instance string `json:"instance"`
	Version  uint32 `json:"version"`
	// DCID is the Destination Connection ID of the first Initial; the Initial keys derive from it.
	DCID string `json:"dcid"`
	// Datagrams are the UDP payloads that carried the first flight, exactly as received
	// (protected), base64. They are the raw evidence: everything else here, and the capture
	// content, is recomputable from them.
	Datagrams []string `json:"datagrams"`
	// DatagramSizes lists the size of every datagram in Datagrams.
	DatagramSizes []int    `json:"datagramSizes"`
	Packets       []Packet `json:"packets"`
	// Complete reports that the whole ClientHello was received, and that it is the handshake's as far
	// as the server can tell: no byte of it came twice with two values, and it is like the one that
	// crypto/tls saw in all that crypto/tls tells of one, which is its cipher suites, extension
	// types, SNI, ALPN, groups, point formats, signature schemes and versions. The inputs of JA4 are
	// among these.
	//
	// The rest is not compared: its random, and what is in the other extensions, such as the
	// transport parameters and the key shares. A client that sends two ClientHellos which differ in
	// that alone, for example one of them in a packet that quic-go drops, may have either one
	// recorded. No more is done about it, since a client that can do so has a QUIC stack of its own:
	// it can send any ClientHello as its real one. So this value tells what a client chose to send,
	// as all of its first flight does, and costs no browser its record.
	Complete bool `json:"complete"`
	// TLSExtensions lists the ClientHello's extension types in wire order.
	TLSExtensions []uint16 `json:"tlsExtensions"`
	ALPN          []string `json:"alpn"`
	SNI           string   `json:"sni"`
	// TransportParametersExtension is the TLS extension that carried the parameters (0x39, or
	// the draft code point 0xffa5).
	TransportParametersExtension uint16               `json:"transportParametersExtension"`
	TransportParameters          []TransportParameter `json:"transportParameters"`
	// Omitted names the members left out because the meta took more than 32 KiB of JSON:
	// "packets" first, then "tlsExtensions", "alpn", "sni" and "transportParameters". Every one
	// of them is recomputable from Datagrams. Absent when nothing was left out.
	Omitted []string `json:"omitted,omitempty"`
}

// bounded returns m, or m without the members derived from its datagrams when its JSON form
// passes maxMetaBytes: first the packets, then the members read from the ClientHello. A browser's
// first flight takes a few KiB, but a crafted one makes the derived members many times larger
// than the datagrams: a run of PING frames lists one frame per byte, and a transport parameter
// of two bytes takes about 25 bytes of JSON. The bundle copies the meta into
// network/connections.jsonl and the raw of net.http3.quic for each of a session's connections,
// so it has to stay small whatever a client sends. Without the derived members the meta fits:
// quic-go reads at most 1452 bytes a datagram, so 8 datagrams take about 16 KiB in base64.
func (m Initial) bounded() Initial {
	if metaSize(m) <= maxMetaBytes {
		return m
	}
	m.Packets, m.Omitted = nil, []string{"packets"}
	if metaSize(m) <= maxMetaBytes {
		return m
	}
	m.TLSExtensions, m.ALPN, m.SNI, m.TransportParameters = nil, nil, "", nil
	m.Omitted = append(m.Omitted, "tlsExtensions", "alpn", "sni", "transportParameters")
	return m
}

// metaSize returns the length of the JSON form of m.
func metaSize(m Initial) int {
	b, err := json.Marshal(m)
	if err != nil {
		return math.MaxInt
	}
	return len(b)
}

// Config configures the HTTP/3 endpoint.
type Config struct {
	// Instance labels every capture.
	Instance string
	// Listen is the UDP address Run binds, for example ":443".
	Listen string
	// MaxFlows bounds the connections tracked before their handshake completes (default 4096).
	// When the table is full, the oldest unclaimed flow makes room.
	MaxFlows int
	// MaxFlowsPerPrefix bounds the flows of one client network, an IPv4 /24 or an IPv6 /48
	// (default 64); its own oldest flow makes room for a new one.
	MaxFlowsPerPrefix int
	// MaxPinned bounds the flows of connections that quic-go has created and the front server has
	// not claimed yet (default 1024); one client network has at most four times MaxFlowsPerPrefix
	// of them. Pinned flows leave the evicting table, so a flood of crafted Initials cannot push a
	// real connection's first flight out before the connection claims it.
	MaxPinned int
	// FlowTTL is how long a flow whose handshake never completes is kept (default 30 s).
	FlowTTL time.Duration
	// RequireRetry has every client prove its address with a Retry (RFC 9000, section 8.1.2)
	// before anything but the first datagram is done for it. A forged source then costs the server
	// no handshake and its victim one packet, shorter than what was sent for it, and what is
	// counted for a network came from there. It takes a client one more round trip. Without it, the
	// server asks for the proof only while its tables are half full.
	RequireRetry bool
	// MaxPerNetwork is how many handshake datagrams of one client network are taken in a minute
	// (DefaultMaxPerNetwork when zero).
	MaxPerNetwork int
	// IdleTimeout is how long a connection stays open without a request under way (default 30 s),
	// whatever its client sends to keep it open. RequestTimeout is how long a request may take to
	// be read and answered (default 60 s).
	IdleTimeout, RequestTimeout time.Duration
	// Admit, when set, is called with the remote address of each client, which RequireRetry has
	// proven, before the handshake. A connection that it refuses is refused; done is called when
	// one that it admits has ended. It must not block: every client waits for it.
	Admit func(remote string) (done func(), ok bool)
	// OnAccept is called with each connection that is served, recorded or not, and OnClose with
	// each once it has ended: the two pair up. OnOpen is called in between with the connections
	// that are registered with the store, which an unrecorded server name, a full or failing store
	// leaves out. A request may outlive its connection.
	OnAccept func(connID string)
	OnOpen   func(ctx context.Context, connID, remote string)
	OnClose  func(connID string)
	// AdmitCapture, when set, is called before a capture of n bytes of a connection is stored, and
	// reports whether it is. The connection goes on either way.
	AdmitCapture func(ctx context.Context, connID, remote string, n int) bool
	// KeepLate, when set, is called after AdmitCapture for a capture that may come once the
	// connection is bound to a session (HTTP/3 SETTINGS), with n the bytes that its record holds
	// beside the content (its meta). It reports whether the capture is stored: a session that keeps
	// its evidence counts it then, as BindConn counted the captures that were there.
	KeepLate func(ctx context.Context, connID string, n int) bool
	// Unrecorded, when set, is called with the server name of each connection, and reports whether
	// nothing of it is recorded. It is served all the same.
	Unrecorded func(serverName string) bool
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
}

// Server is the HTTP/3 front of nunchi-server. It serves the front server's handler over QUIC,
// registers every connection with the store (transport "quic") and records the client's first
// flight as a store.CaptureQUICInitial capture; handlers find the connection id with
// store.ConnIDFrom, as for TCP.
type Server struct {
	cfg     Config
	rec     store.Recorder
	tls     *tls.Config
	handler http.Handler
	log     *slog.Logger

	rate *probe.Rate // of handshake datagrams, by client network

	mu     sync.Mutex
	flows  *probe.Bounded[string, netip.Prefix, *flow] // by client address, until quic-go creates a connection
	pinned *probe.Bounded[string, netip.Prefix, *flow] // flows of created connections, until claimed
	open   map[*connection]struct{}                    // connections that are served
	ending bool                                        // Serve ends: no connection is served any more

	watches  *probe.Bounded[string, netip.Prefix, *h3watch] // by client address, of created connections (settings.go)
	randoms  map[string]*h3watch                            // the same watches, by their ClientHello's random
	watching atomic.Int64                                   // how many watches there are
	cidLen   int                                            // connIDLen

	tokenAge time.Duration // how long a connection's token proves an address for the next one: quic-go's default when zero
}

// flow is the first flight of a client that has no connection yet, or whose connection is not
// claimed yet: the datagrams that came, and the ClientHello in them. A client that cannot answer
// can send a flight whose frames, or their description, take many times its size, so neither is
// kept: what the flight means is worked out when a connection claims the flow (describe).
type flow struct {
	mu        sync.Mutex
	keys      *initialKeys
	version   uint32
	odcid     []byte
	datagrams [][]byte      // as received, at most maxFlowDatagrams
	stream    *cryptoStream // what came of the ClientHello, until that is whole
	hello     []byte        // the ClientHello, once it is whole
	conflict  bool          // whether a byte of the ClientHello came twice, with two values
	seen      *helloSummary // what crypto/tls saw, once it did
	h3        *h3watch      // the watch of its connection's control stream, once quic-go created that
	started   time.Time
}

func (f *flow) complete() bool { return f.hello != nil }

// New returns the module. tlsConf must hold the front server's certificates; handler serves the
// same routes as over TCP.
func New(cfg Config, rec store.Recorder, tlsConf *tls.Config, handler http.Handler) (*Server, error) {
	if rec == nil {
		return nil, errors.New("quiccap: nil store.Recorder")
	}
	if tlsConf == nil || (len(tlsConf.Certificates) == 0 && tlsConf.GetCertificate == nil && tlsConf.GetConfigForClient == nil) {
		return nil, errors.New("quiccap: TLS config without certificates")
	}
	if handler == nil {
		return nil, errors.New("quiccap: nil handler")
	}
	if cfg.MaxFlows <= 0 {
		cfg.MaxFlows = 4096
	}
	if cfg.MaxFlowsPerPrefix <= 0 {
		cfg.MaxFlowsPerPrefix = 64
	}
	if cfg.MaxPinned <= 0 {
		cfg.MaxPinned = 1024
	}
	if cfg.FlowTTL <= 0 {
		cfg.FlowTTL = 30 * time.Second
	}
	if cfg.MaxPerNetwork <= 0 {
		cfg.MaxPerNetwork = DefaultMaxPerNetwork
	}
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = 30 * time.Second
	}
	if cfg.RequestTimeout <= 0 {
		cfg.RequestTimeout = 60 * time.Second
	}
	if cfg.Admit != nil && !cfg.RequireRetry {
		return nil, errors.New("quiccap: Admit counts proven addresses: it needs RequireRetry")
	}
	s := &Server{cfg: cfg, rec: rec, tls: tlsConf, handler: handler, log: cfg.Logger, rate: probe.NewRate(nil),
		flows:   probe.NewBounded[string, netip.Prefix, *flow](cfg.MaxFlows, cfg.MaxFlowsPerPrefix),
		pinned:  probe.NewBounded[string, netip.Prefix, *flow](cfg.MaxPinned, 4*cfg.MaxFlowsPerPrefix),
		open:    map[*connection]struct{}{},
		watches: probe.NewBounded[string, netip.Prefix, *h3watch](cfg.MaxPinned, 4*cfg.MaxFlowsPerPrefix),
		randoms: map[string]*h3watch{}, cidLen: connIDLen}
	if s.log == nil {
		s.log = slog.Default()
	}
	return s, nil
}

// Name identifies the module.
func (s *Server) Name() string { return "quiccap" }

// Run binds Config.Listen and serves HTTP/3 until ctx is cancelled.
func (s *Server) Run(ctx context.Context) error {
	if s.cfg.Listen == "" {
		return errors.New("quiccap: Config.Listen is empty")
	}
	pc, err := net.ListenPacket("udp", s.cfg.Listen)
	if err != nil {
		return fmt.Errorf("quiccap: listen: %w", err)
	}
	return s.Serve(ctx, pc)
}

// Serve serves HTTP/3 on pc until ctx is cancelled, then closes it once the requests under way are
// answered, but no later than shutdownGrace. It returns nil after a clean shutdown.
//
// A connection is served once its handshake is complete, and takes no 0-RTT requests: TLS over TCP
// has none here either, and anyone who recorded a client's 0-RTT flight could send it again, from
// another address, with the cookies that are in it.
func (s *Server) Serve(ctx context.Context, pc net.PacketConn) error {
	tr := &quic.Transport{
		Conn:               &capturingConn{PacketConn: pc, s: s},
		ConnectionIDLength: s.cidLen,
		// Called when quic-go creates a connection for a client's Initial, before the handshake.
		ConnContext: s.admit,
		MaxTokenAge: s.tokenAge,
		// quic-go answers a new client with a Retry first when this says so: a spoofed source never
		// gets a connection, while a real client proves its address within one round trip.
		VerifySourceAddress: func(addr net.Addr) bool { return s.cfg.RequireRetry || s.crowded(addr) },
	}
	ln, err := tr.Listen(http3.ConfigureTLSConfig(s.watchHello(s.tls)), &quic.Config{
		MaxIncomingStreams: maxStreams, MaxIncomingUniStreams: maxUniStreams,
		InitialStreamReceiveWindow: maxUnread, MaxStreamReceiveWindow: maxUnread,
		InitialConnectionReceiveWindow: maxUnread, MaxConnectionReceiveWindow: maxUnread,
	})
	if err != nil {
		_ = pc.Close()
		return fmt.Errorf("quiccap: listen: %w", err)
	}
	ended := make(chan error, 1)
	var serving sync.WaitGroup
	go func() {
		for {
			conn, err := ln.Accept(ctx)
			if err != nil {
				ended <- err
				return
			}
			serving.Go(func() { s.serveConn(conn) })
		}
	}()
	tick := time.NewTicker(s.cfg.FlowTTL / 3)
	defer tick.Stop()
	for accepting := true; accepting; {
		select {
		case err = <-ended:
			accepting = false
		case <-tick.C:
			s.expire(time.Now())
		}
	}
	// No connection is made any more. Those that wait to be accepted are closed, so that their
	// clients know that nobody serves them.
	closed := ln.Close()
	for {
		conn, err := ln.Accept(context.Background())
		if err != nil {
			break
		}
		_ = conn.CloseWithError(quic.ApplicationErrorCode(http3.ErrCodeNoError), "")
	}
	s.endConnections()
	served := make(chan struct{})
	go func() { serving.Wait(); close(served) }()
	select {
	case <-served:
	case <-time.After(shutdownGrace):
	}
	closed = errors.Join(closed, tr.Close(), pc.Close())
	switch {
	case ctx.Err() == nil:
		return fmt.Errorf("quiccap: %w", err)
	case errors.Is(closed, net.ErrClosed):
		return nil
	}
	return closed
}

var (
	errUnproven = errors.New("quiccap: the client has not proven its address")
	errRefused  = errors.New("quiccap: the client's network has its share of connections")
)

// admit decides about a connection that quic-go is about to create, before its handshake, and
// pins its first flight.
func (s *Server) admit(ctx context.Context, info *quic.ClientInfo) (context.Context, error) {
	if s.cfg.RequireRetry && !info.AddrVerified {
		return nil, errUnproven
	}
	if s.cfg.Admit != nil {
		done, ok := s.cfg.Admit(info.RemoteAddr.String())
		if !ok {
			s.mu.Lock()
			s.flows.Delete(info.RemoteAddr.String())
			s.mu.Unlock()
			return nil, errRefused
		}
		context.AfterFunc(ctx, done) // it ends with its connection, also when the handshake fails
	}
	return s.pinFlow(ctx, info)
}

// pinFlow moves the first flight of a connection that quic-go has just created out of the
// evicting table, so that no flood can push it out before record claims it. It is the newest one
// that came from the address: the earlier ones got a Retry, or were an earlier connection's. The
// pin ends when the connection's context does (its handshake failed or it closed), or when the
// address has a newer one.
func (s *Server) pinFlow(ctx context.Context, info *quic.ClientInfo) (context.Context, error) {
	key := info.RemoteAddr.String()
	s.mu.Lock()
	defer s.mu.Unlock()
	f, ok := s.flows.Delete(key)
	if !ok {
		return ctx, nil
	}
	s.pinned.Delete(key)
	s.pinned.Add(key, probe.SourcePrefix(info.RemoteAddr), f)
	w := s.newWatch(key, probe.SourcePrefix(info.RemoteAddr), f.version)
	f.mu.Lock()
	f.h3 = w
	f.mu.Unlock()
	p := weak.Make(f) // what hangs on the context stays for as long as the connection does
	context.AfterFunc(ctx, func() {
		s.unpin(key, p.Value())
		w.end()
	})
	return context.WithValue(ctx, flowKey{}, p), nil
}

// unpin ends the pin of a flow, if that is still the one of its address.
func (s *Server) unpin(key string, f *flow) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if cur, ok := s.pinned.Get(key); ok && cur == f {
		s.pinned.Delete(key)
	}
}

// crowded reports whether either table is half full, when quic-go should verify new clients'
// addresses with a Retry before creating their connections.
func (s *Server) crowded(net.Addr) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.flows.Len() >= s.cfg.MaxFlows/2 || s.pinned.Len() >= s.cfg.MaxPinned/2
}

// expire forgets flows whose handshake never completed. Flows are kept in the order they started,
// so the walk stops at the first one that is young enough.
func (s *Server) expire(now time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.flows.Range(func(addr string, f *flow) bool {
		if now.Sub(f.started) < s.cfg.FlowTTL {
			return false
		}
		s.flows.Delete(addr)
		return true
	})
	// A pinned flow ends with its connection; this only catches what that missed.
	s.pinned.Range(func(addr string, f *flow) bool {
		if now.Sub(f.started) < 2*s.cfg.FlowTTL {
			return false
		}
		s.pinned.Delete(addr)
		return true
	})
}

// record registers an accepted connection and its first flight with the store, and returns its id.
// One that the store takes no record of is served all the same, as one over TCP is: a visitor's
// deletion may come on it, which a full store waits for. It ends with the first answer that would
// need the record.
func (s *Server) record(conn *quic.Conn) (id string) {
	key := conn.RemoteAddr().String()
	f := flightOf(conn.Context()) // and no other that came from the address
	s.unpin(key, f)

	var w *h3watch
	if f != nil {
		f.mu.Lock()
		w = f.h3
		f.mu.Unlock()
	}
	claimed := false
	defer func() {
		if w != nil && !claimed {
			w.end()
		}
	}()

	id = store.NewID("c")
	if s.cfg.OnAccept != nil {
		s.cfg.OnAccept(id)
	}
	if s.cfg.Unrecorded != nil && s.cfg.Unrecorded(conn.ConnectionState().TLS.ServerName) {
		return id
	}
	ctx := context.WithoutCancel(conn.Context())
	c := store.Conn{ID: id, Transport: "quic", Listener: "quic", Local: conn.LocalAddr().String(), Remote: key, AcceptedAt: time.Now().UTC()}
	if err := s.rec.OpenConn(ctx, c); err != nil {
		s.log.Error("quiccap: open connection", "err", err)
		return id
	}
	if s.cfg.OnOpen != nil {
		s.cfg.OnOpen(ctx, id, key)
	}
	if f != nil {
		meta, hello := f.describe(s.cfg.Instance)
		s.storeFlight(ctx, id, key, hello, meta.bounded())
	}
	if w != nil {
		claimed = true
		w.claim(ctx, id)
	}
	return id
}

func (s *Server) storeFlight(ctx context.Context, id, remote string, hello []byte, meta Initial) {
	if admit := s.cfg.AdmitCapture; admit != nil && !admit(ctx, id, remote, len(hello)+metaSize(meta)) {
		return
	}
	switch _, err := s.rec.AddCapture(ctx, id, store.CaptureQUICInitial, MediaType, hello, meta); {
	case err == nil:
	case errors.Is(err, store.ErrConnFull): // the store counts it on the connection
		s.log.Debug("quiccap: store first flight", "conn", id, "err", err)
	default:
		s.log.Error("quiccap: store first flight", "conn", id, "err", err)
	}
}

// track feeds a datagram from src into its flow. It never modifies b.
func (s *Server) track(b []byte, src net.Addr) {
	if len(b) < minInitialDatagram || b[0]&0x80 == 0 {
		return
	}
	h, err := parseLongHeader(b)
	if err != nil || h.typ != "initial" {
		return
	}
	key := src.String()
	s.mu.Lock()
	made, _ := s.pinned.Get(key) // of the connection that is being made
	waits, _ := s.flows.Get(key)
	s.mu.Unlock()
	for _, f := range []*flow{made, waits} {
		if f != nil && f.sameConnection(b, h) {
			f.add(b)
			return
		}
	}
	// Only a client's first Initial starts a flow, and its Destination Connection ID has at least
	// 8 bytes (RFC 9000, section 7.2). Later Initials address the connection ID the server chose,
	// which may be shorter (quic-go's are 4 bytes); they belong to a tracked flow or to nothing.
	// The exception is the Initial that answers a Retry: it carries the Retry's token, addresses the
	// Retry's connection ID and derives new keys from it, and repeats the ClientHello.
	if len(h.dcid) < 8 && h.tokenLen == 0 {
		return
	}
	keys, err := newInitialKeys(h.version, h.dcid)
	if err != nil || !startsHandshake(b, h, keys) {
		return
	}
	nf := &flow{keys: keys, version: h.version, odcid: slices.Clone(h.dcid), started: time.Now()}
	s.mu.Lock()
	// The one that waited is of the same client before its Retry, or of an earlier connection.
	s.flows.Delete(key)
	s.flows.Add(key, probe.SourcePrefix(src), nf) // evicts the oldest flow when the table is full
	s.mu.Unlock()
	nf.add(b)
}

// startsHandshake reports whether the Initial packet at the start of b opens with the keys of its
// own Destination Connection ID and carries CRYPTO data, as a client's first Initial does. Junk
// datagrams that only look like Initials fail the AEAD check and never take a slot in the table.
func startsHandshake(b []byte, h longHeader, keys *initialKeys) bool {
	_, _, payload, err := decryptInitial(slices.Clone(b[:h.end]), h, keys)
	if err != nil {
		return false
	}
	found := false
	_ = eachFrame(payload, func(fr frame) { found = found || fr.typ == "crypto" })
	return found
}

// sameConnection reports whether the Initial packet at the start of b belongs to f. After the
// server's first Initial the client switches to the connection ID the server chose, of any
// length, but keeps the keys derived from the original one (RFC 9001, section 5.2), so membership
// is decided by decryption. Such packets can carry the rest of the ClientHello, for example a
// retransmission after loss.
func (f *flow) sameConnection(b []byte, h longHeader) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	if bytes.Equal(f.odcid, h.dcid) {
		return true
	}
	_, _, _, err := decryptInitial(slices.Clone(b[:h.end]), h, f.keys)
	return err == nil
}

// add keeps a datagram and collects the CRYPTO data of its Initial packets, until the ClientHello
// is whole.
func (f *flow) add(datagram []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.complete() || len(f.datagrams) >= maxFlowDatagrams {
		return
	}
	f.datagrams = append(f.datagrams, slices.Clone(datagram))
	if f.stream == nil {
		f.stream = new(cryptoStream)
	}
	eachPacket(datagram, f.keys, func(_ longHeader, _ *uint64, _ int, payload []byte) {
		_ = eachFrame(payload, func(fr frame) { f.stream.add(fr.offset, fr.data) })
	})
	if hello, whole := f.stream.hello(); whole {
		f.hello, f.conflict, f.stream = hello, f.stream.conflict, nil
	}
}

// cryptoStream is the start of a flight's CRYPTO stream. A byte that comes twice has to come with
// the same value (RFC 9000, section 2.2). Of one that does not the first is kept; quic-go may have
// taken another.
type cryptoStream struct {
	b        [maxHello]byte
	came     [maxHello / 8]byte // a bit for each byte of b
	n        int                // how many bytes of b came, up to the first that did not
	conflict bool               // whether one came twice, with two values
}

func (s *cryptoStream) has(i int) bool { return s.came[i/8]&(1<<(i%8)) != 0 }

func (s *cryptoStream) add(offset uint64, data []byte) {
	if offset >= maxHello {
		return
	}
	at := int(offset)
	for i, b := range data[:min(len(data), maxHello-at)] {
		if i += at; !s.has(i) {
			s.b[i] = b
			s.came[i/8] |= 1 << (i % 8)
		} else if s.b[i] != b {
			s.conflict = true
		}
	}
	for s.n < maxHello && s.has(s.n) {
		s.n++
	}
}

// hello returns a copy of the ClientHello, as much of it as came, and whether that is all of it.
func (s *cryptoStream) hello() ([]byte, bool) {
	if s.n < 4 {
		return slices.Clone(s.b[:s.n]), false
	}
	need := 4 + (int(s.b[1])<<16 | int(s.b[2])<<8 | int(s.b[3]))
	return slices.Clone(s.b[:min(s.n, need)]), s.n >= need
}

// eachPacket calls do with each long-header packet of a datagram, and for an Initial packet that
// opens with keys with its packet number, the length of that, and the payload.
func eachPacket(datagram []byte, keys *initialKeys, do func(h longHeader, pn *uint64, pnLen int, payload []byte)) {
	buf := slices.Clone(datagram)
	for len(buf) > 0 {
		h, err := parseLongHeader(buf)
		if err != nil {
			return // trailing padding or a short-header packet
		}
		if h.typ == "initial" {
			if pn, pnLen, payload, err := decryptInitial(buf[:h.end], h, keys); err == nil {
				do(h, &pn, pnLen, payload)
				buf = buf[h.end:]
				continue
			}
		}
		do(h, nil, 0, nil)
		buf = buf[h.end:]
	}
}

// describe returns the flight as its capture: the meta and the content.
func (f *flow) describe(instance string) (Initial, []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	m := Initial{Instance: instance, Version: f.version, DCID: hex.EncodeToString(f.odcid), Complete: f.complete()}
	for i, d := range f.datagrams {
		m.Datagrams = append(m.Datagrams, base64.StdEncoding.EncodeToString(d))
		m.DatagramSizes = append(m.DatagramSizes, len(d))
		eachPacket(d, f.keys, func(h longHeader, pn *uint64, pnLen int, payload []byte) {
			frames, _ := parseFrames(payload)
			m.Packets = append(m.Packets, Packet{
				Datagram:     i,
				Type:         h.typ,
				Length:       h.end,
				PacketNumber: pn,
				PNLength:     pnLen,
				DCID:         hex.EncodeToString(h.dcid),
				SCID:         hex.EncodeToString(h.scid),
				TokenLength:  h.tokenLen,
				Frames:       frames,
			})
		})
	}
	hello := slices.Clone(f.hello)
	switch {
	case f.complete():
		s, err := parseClientHello(hello)
		if f.conflict || f.seen == nil || !f.seen.like(s) {
			m.Complete = false
		} else if err == nil {
			m.TLSExtensions = s.Extensions
			m.ALPN = s.ALPN
			m.SNI = s.SNI
			m.TransportParametersExtension = s.ParamsExt
			m.TransportParameters = s.Params
		}
	case f.stream != nil:
		hello, _ = f.stream.hello()
	}
	return m, hello
}

// capturingConn is the PacketConn handed to quic-go.
type capturingConn struct {
	net.PacketConn
	s *Server
}

func (cc *capturingConn) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, addr, err := cc.PacketConn.ReadFrom(p)
		if err != nil {
			return n, addr, err
		}
		// Long headers are those of the handshake; a connection that is open sends short ones.
		if n > 0 && p[0]&0x80 != 0 && cc.s.rate.Count(probe.SourcePrefix(addr)) > cc.s.cfg.MaxPerNetwork {
			continue
		}
		cc.s.watchDatagram(p[:n], addr)
		cc.s.track(p[:n], addr)
		return n, addr, nil
	}
}

// SetReadBuffer, SetWriteBuffer and SyscallConn let quic-go size the socket buffers and set the
// DF bit on the underlying socket. The wrapper deliberately does not offer ReadMsgUDP, so quic-go
// reads through ReadFrom and every datagram passes the capture.
func (cc *capturingConn) SetReadBuffer(n int) error {
	if s, ok := cc.PacketConn.(interface{ SetReadBuffer(int) error }); ok {
		return s.SetReadBuffer(n)
	}
	return errors.New("quiccap: socket does not support SetReadBuffer")
}

func (cc *capturingConn) SetWriteBuffer(n int) error {
	if s, ok := cc.PacketConn.(interface{ SetWriteBuffer(int) error }); ok {
		return s.SetWriteBuffer(n)
	}
	return errors.New("quiccap: socket does not support SetWriteBuffer")
}

func (cc *capturingConn) SyscallConn() (syscall.RawConn, error) {
	if s, ok := cc.PacketConn.(interface {
		SyscallConn() (syscall.RawConn, error)
	}); ok {
		return s.SyscallConn()
	}
	return nil, errors.New("quiccap: socket does not support SyscallConn")
}
