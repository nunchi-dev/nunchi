package stun

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"time"

	"github.com/pion/logging"
	pionstun "github.com/pion/stun/v3"
	"github.com/pion/turn/v4"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// DefaultRealm is the TURN realm used when Config.Realm is empty.
const DefaultRealm = "nunchi"

// DefaultBudget bounds what one page nonce may add. A browser gathering against three probe
// addresses sends a few dozen requests, retransmissions included.
var DefaultBudget = probe.Budget{Records: 128, Bytes: 256 << 10}

// DefaultSessionBudget bounds what all nonces of one session may add together.
var DefaultSessionBudget = probe.Budget{Records: 2048, Bytes: 2 << 20}

// recordWorkers write queued records in parallel. A single writer, at several store round trips a
// record, built a backlog of seconds under load: long enough for a visitor's payload to consume
// the nonce first, after which the store refuses the records that arrived before it.
const recordWorkers = 16

// recordQueue is how many records may wait for the store. The STUN loop never waits for the
// store; when the queue is full, records are dropped (and counted).
const recordQueue = 4096

// recordShare is how many of these places the requests of one client network hold at most, so
// that a network that floods the probe loses its own records and not those of the others.
const recordShare = recordQueue / 8

// DefaultMaxPerNetwork is how many datagrams of one client network (an IPv4 /24 or IPv6 /48) an
// instance takes in a minute. A page sends a few dozen. The source of a datagram is not proven:
// the limit also bounds what a flood of forged requests makes the probe send to the network whose
// addresses it forges. An answer is at most five times as long as its request (the 401 to an
// Allocate of 20 bytes), so that is at most about 1.2 MB a minute.
const DefaultMaxPerNetwork = 12_000

// backlogWait tells a record lost to a store backlog from one sent too late. A record whose nonce
// closed (its page's payload arrived) is refused either way. Writers take a record within
// milliseconds, so one that waited this long for a writer was held up by the store, which is
// worth a warning; one that did not wait was sent after the payload, which is no loss.
const backlogWait = time.Second

// Config configures one STUN/TURN probe instance.
type Config struct {
	// Instance labels every record, for example "a" or "b".
	Instance string
	// Listen lists the UDP addresses Run binds, for example ":3478" and an alternate port such
	// as ":3479" that lets ClassifyMapping detect port-dependent mapping.
	Listen []string
	// PublicIP is the address clients send to. It is recorded as the probe address when a
	// listener is bound to an unspecified address (0.0.0.0 or ::). Instances that take part in
	// NAT classification must have different public IPs.
	PublicIP netip.Addr
	// Public lists the address that clients send to for each listener, in the order of Listen (or
	// of Serve's sockets). It is recorded as the probe address, whatever the listener is bound to,
	// so it is what tells the listeners of one process apart when they are behind a NAT or bound
	// to an unspecified address. PublicIP and the listener's own address apply when it is empty.
	Public []netip.AddrPort
	// Realm is the TURN realm; DefaultRealm when empty.
	Realm string
	// Secret is the TURN REST shared secret (see Credentials). Without it the instance answers
	// STUN only and records nothing, because nothing can be tied to a page.
	Secret []byte
	// HoldWindow is how long an unauthenticated request waits for an authentication from the
	// same source (default 5 s).
	HoldWindow time.Duration
	// AttributionWindow is how long an authenticated source attributes later requests
	// (default 15 s: ICE gathering takes a few seconds, and a short window keeps a carrier-grade
	// NAT that reuses the mapped port for another subscriber from being misattributed).
	AttributionWindow time.Duration
	// Budget bounds the records one page nonce may add (DefaultBudget when zero). Records are
	// kept only for nonces the store still admits for probes (fresh, not consumed), so a TURN
	// credential copied out of a bundle adds nothing.
	Budget probe.Budget
	// SessionBudget bounds what all nonces of one session may add together (DefaultSessionBudget
	// when zero).
	SessionBudget probe.Budget
	// MaxNonces and MaxSessions bound the nonces and sessions whose usage the module tracks
	// (probe.GateConfig; its defaults when zero).
	MaxNonces, MaxSessions int
	// MaxPerNetwork is how many datagrams of one client network are read in a minute
	// (DefaultMaxPerNetwork when zero). Others are dropped unread and unanswered.
	MaxPerNetwork int
	// Streams are listeners for TURN over TCP and TLS (stream.go), served with the sockets.
	Streams []Stream
	// StreamCounts, when set, counts the connections of Streams that open, close and are refused,
	// by transport (TransportTCP, TransportTLS).
	StreamCounts StreamCounter
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Server is a STUN/TURN probe module: nunchi-server runs it next to the front server (Run), or
// a test serves it on its own sockets (Serve).
type Server struct {
	cfg   Config
	rec   store.Recorder
	log   *slog.Logger
	gate  *probe.Gate
	queue chan queuedRecord
	share *probe.Share // of the queue, by client network
	rate  *probe.Rate  // of datagrams, by client network
	ended chan error   // gets the error of a socket that can no longer be read
	// nonces binds TURN NONCE values to the client address they were sent to; nil without a
	// Secret, when nothing authenticates.
	nonces *nonceBinder

	streams streamSlots // the connections of the stream listeners

	mu      sync.Mutex
	attr    *attributor
	labels  map[string]listenerLabel // by network and local address of a listener
	dropped int

	losses *probe.Losses // what was dropped for lack of a place

	lateSince int       // records lost to a backlog since lateLog
	lateLog   time.Time // when noteLate last warned
}

// New validates cfg and returns the module. It binds nothing until Run or Serve.
func New(cfg Config, rec store.Recorder) (*Server, error) {
	if rec == nil {
		return nil, errors.New("stun: nil store.Recorder")
	}
	if cfg.Realm == "" {
		cfg.Realm = DefaultRealm
	}
	if cfg.HoldWindow <= 0 {
		cfg.HoldWindow = 5 * time.Second
	}
	if cfg.AttributionWindow <= 0 {
		cfg.AttributionWindow = 15 * time.Second
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Budget == (probe.Budget{}) {
		cfg.Budget = DefaultBudget
	}
	if cfg.SessionBudget == (probe.Budget{}) {
		cfg.SessionBudget = DefaultSessionBudget
	}
	if cfg.MaxPerNetwork <= 0 {
		cfg.MaxPerNetwork = DefaultMaxPerNetwork
	}
	s := &Server{cfg: cfg, rec: rec, log: cfg.Logger, labels: map[string]listenerLabel{}, queue: make(chan queuedRecord, recordQueue),
		share: probe.NewShare(recordShare), rate: probe.NewRate(cfg.Now), ended: make(chan error, 1)}
	if s.log == nil {
		s.log = slog.Default()
	}
	s.losses = probe.NewLosses(func(n int) {
		s.log.Warn("stun: requests were dropped: more came than may wait for the store, or for their page's credentials", "instance", s.cfg.Instance, "count", n)
	})
	gate, err := probe.NewGate(rec, probe.GateConfig{Module: "stun", Budget: cfg.Budget, Session: cfg.SessionBudget, MaxNonces: cfg.MaxNonces, MaxSessions: cfg.MaxSessions, Logger: s.log, Now: cfg.Now})
	if err != nil {
		return nil, fmt.Errorf("stun: %w", err)
	}
	s.gate = gate
	if len(cfg.Secret) > 0 {
		s.nonces = newNonceBinder(cfg.Now, func(username, realm string) ([]byte, bool) {
			return s.authenticate(username, realm, nil)
		})
	}
	return s, nil
}

type queuedRecord struct {
	nonce  string
	group  netip.Prefix // the network of the client
	obs    store.Observation
	queued time.Time // when the record was handed to the writers
}

// writeRecords stores queued records with recordWorkers writers until stop is closed, then
// stores what is still queued. A record is kept only when the nonce may still add probe evidence
// and its budgets allow.
func (s *Server) writeRecords(stop <-chan struct{}, done chan<- struct{}) {
	defer close(done)
	var wg sync.WaitGroup
	for range recordWorkers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case r := <-s.queue:
					s.write(r)
				case <-stop:
					for {
						select {
						case r := <-s.queue:
							s.write(r)
						default:
							return
						}
					}
				}
			}
		}()
	}
	wg.Wait()
}

func (s *Server) write(r queuedRecord) {
	defer s.share.Release(r.group)
	switch s.gate.RecordOutcome(context.Background(), r.nonce, r.obs) {
	case probe.Recorded:
	case probe.Closed:
		s.drop(1)
		if now := s.cfg.Now(); now.Sub(r.queued) >= backlogWait {
			s.noteLate(now, now.Sub(r.queued))
		}
	default:
		s.drop(1)
	}
}

// noteLate counts records that waited for a writer (backlogWait or longer) and were then refused
// because their nonce had closed, and warns at most every 10 s with how long the latest one
// waited, so that a backlog losing evidence shows.
func (s *Server) noteLate(now time.Time, waited time.Duration) {
	s.mu.Lock()
	s.lateSince++
	logNow := now.Sub(s.lateLog) >= 10*time.Second
	n := s.lateSince
	if logNow {
		s.lateLog, s.lateSince = now, 0
	}
	s.mu.Unlock()
	if logNow {
		s.log.Warn("stun: records waited for the store and were refused because their nonce had closed",
			"instance", s.cfg.Instance, "count", n, "waited", waited.String())
	}
}

// Name identifies the module.
func (s *Server) Name() string { return "stun" }

// Run binds Config.Listen and serves until ctx is cancelled.
func (s *Server) Run(ctx context.Context) error {
	if len(s.cfg.Listen) == 0 {
		return errors.New("stun: Config.Listen is empty")
	}
	var conns []net.PacketConn
	for _, addr := range s.cfg.Listen {
		pc, err := net.ListenPacket("udp", addr)
		if err != nil {
			for _, c := range conns {
				_ = c.Close()
			}
			return fmt.Errorf("stun: listen %s: %w", addr, err)
		}
		conns = append(conns, pc)
	}
	return s.Serve(ctx, conns...)
}

// Serve answers STUN and TURN on conns until ctx is cancelled, then closes them and records the
// requests still waiting for attribution. It returns nil after a clean shutdown, and an error when
// one of conns can no longer be read: pion would stop serving it without a word.
func (s *Server) Serve(ctx context.Context, conns ...net.PacketConn) error {
	if len(conns) == 0 && len(s.cfg.Streams) == 0 {
		return errors.New("stun: no sockets")
	}
	if len(s.cfg.Public) > 0 && len(s.cfg.Public) != len(conns) {
		return fmt.Errorf("stun: %d public addresses for %d sockets", len(s.cfg.Public), len(conns))
	}
	pcs := make([]turn.PacketConnConfig, 0, len(conns))
	s.mu.Lock()
	if s.attr != nil {
		s.mu.Unlock()
		return errors.New("stun: Serve called twice")
	}
	s.attr = newAttributor(s.cfg.HoldWindow, s.cfg.AttributionWindow)
	for i, c := range conns {
		label := s.probeAddr(c.LocalAddr())
		if len(s.cfg.Public) > 0 {
			label = netip.AddrPortFrom(s.cfg.Public[i].Addr().Unmap(), s.cfg.Public[i].Port()).String()
		}
		s.labels[labelKey(c.LocalAddr())] = listenerLabel{label, TransportUDP}
		pcs = append(pcs, turn.PacketConnConfig{
			PacketConn:        &recordingConn{PacketConn: c, srv: s, label: label, buf: make([]byte, 1<<16)},
			PermissionHandler: func(net.Addr, net.IP) bool { return false },
		})
	}
	lcs := make([]turn.ListenerConfig, 0, len(s.cfg.Streams))
	for _, st := range s.cfg.Streams {
		label := s.probeAddr(st.Listener.Addr())
		if st.Public.IsValid() {
			label = netip.AddrPortFrom(st.Public.Addr().Unmap(), st.Public.Port()).String()
		}
		transport := TransportTCP
		if st.TLS != nil {
			transport = TransportTLS
		}
		s.labels[labelKey(st.Listener.Addr())] = listenerLabel{label, transport}
		lcs = append(lcs, turn.ListenerConfig{
			Listener:              &streamListener{Listener: st.Listener, srv: s, tls: st.TLS, label: label, transport: transport},
			RelayAddressGenerator: noRelay{},
			PermissionHandler:     func(net.Addr, net.IP) bool { return false },
		})
	}
	s.mu.Unlock()

	quiet := logging.NewDefaultLoggerFactory()
	quiet.Writer = io.Discard
	tcfg := turn.ServerConfig{
		PacketConnConfigs: pcs,
		ListenerConfigs:   lcs,
		Realm:             s.cfg.Realm,
		LoggerFactory:     quiet,
		InboundMTU:        maxMessage,
		// Every authenticated Allocate is refused after it has been recorded: the probe never
		// relays traffic.
		QuotaHandler: func(string, string, net.Addr) bool { return false },
		EventHandler: turn.EventHandler{OnAuth: s.onAuth},
	}
	if len(s.cfg.Secret) > 0 {
		tcfg.AuthHandler = s.authenticate
	}
	ts, err := turn.NewServer(tcfg)
	if err != nil {
		for _, c := range conns {
			_ = c.Close()
		}
		for _, st := range s.cfg.Streams {
			_ = st.Listener.Close()
		}
		return fmt.Errorf("stun: start server: %w", err)
	}

	stop, written := make(chan struct{}), make(chan struct{})
	go s.writeRecords(stop, written)
	tick := time.NewTicker(s.cfg.HoldWindow / 4)
	defer tick.Stop()
	var failed error
	for running := true; running; {
		select {
		case <-ctx.Done():
			running = false
		case err := <-s.ended:
			if running = false; ctx.Err() == nil {
				failed = fmt.Errorf("stun: read: %w", err)
			}
		case <-tick.C:
			s.release(s.attr.expire(s.cfg.Now()))
		}
	}
	err = ts.Close()
	s.streams.end()
	s.release(s.attr.drain())
	close(stop)
	<-written
	s.losses.Flush()
	if failed != nil {
		return failed // ts.Close fails as well, on the socket that is closed already
	}
	return err
}

// Dropped reports how many requests could not be tied to a page and were not recorded.
func (s *Server) Dropped() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dropped
}

// probeAddr is the address recorded as "server": the listener's address, with the configured
// public IP when the listener is bound to an unspecified address.
func (s *Server) probeAddr(a net.Addr) string {
	ap, err := netip.ParseAddrPort(a.String())
	if err != nil {
		return a.String()
	}
	ip := ap.Addr().Unmap()
	if ip.IsUnspecified() && s.cfg.PublicIP.IsValid() {
		ip = s.cfg.PublicIP.Unmap()
	}
	return netip.AddrPortFrom(ip, ap.Port()).String()
}

// listenerLabel is what a listener's records say of it: the probe address, and the transport.
type listenerLabel struct{ label, transport string }

// labelKey names a listener by its network and address: a UDP socket and a TCP listener may have
// one address.
func labelKey(a net.Addr) string { return a.Network() + "/" + a.String() }

func (s *Server) label(local net.Addr) listenerLabel {
	s.mu.Lock()
	l, ok := s.labels[labelKey(local)]
	s.mu.Unlock()
	if ok {
		return l
	}
	return listenerLabel{s.probeAddr(local), TransportUDP}
}

// authenticate implements turn.AuthHandler for REST credentials.
func (s *Server) authenticate(username, realm string, _ net.Addr) ([]byte, bool) {
	if realm != s.cfg.Realm {
		return nil, false
	}
	expires, _, err := ParseUsername(username)
	if err != nil || !s.cfg.Now().Before(expires) {
		return nil, false
	}
	return turn.GenerateAuthKey(username, realm, password(s.cfg.Secret, username)), true
}

func (s *Server) onAuth(src, dst net.Addr, protocol, username, realm, method string, verdict bool) {
	now := s.cfg.Now()
	l := s.label(dst)
	server := l.label
	_, nonce, err := ParseUsername(username)
	if !verdict || err != nil {
		s.drop(1)
		return
	}
	group := probe.SourcePrefix(src)
	s.emit(group, s.attr.verified(server+"|"+src.String(), group, nonce, username, now))
	s.record(nonce, group, now, Auth{
		Type:      TypeTURNAuth,
		Instance:  s.cfg.Instance,
		Transport: l.transport, // how the request came, as a message's
		Server:    server,
		Client:    src.String(),
		Method:    method,
		Username:  username,
		Realm:     realm,
		Verdict:   verdict,
	})
}

func (s *Server) received(label string, b []byte, src net.Addr) {
	s.receivedVia(label, TransportUDP, b, src)
}

// receivedVia records a request that came over transport.
func (s *Server) receivedVia(label, transport string, b []byte, src net.Addr) {
	tx, ok := decodeTransaction(b, s.cfg.Instance, label, src.String())
	if !ok {
		return
	}
	tx.Transport = transport
	group := probe.SourcePrefix(src)
	s.emit(group, s.attr.packet(label+"|"+src.String(), group, tx, s.cfg.Now()))
}

// emit records the requests that could be attributed to a page, of a client in group, and drops
// those that had to make room for others.
func (s *Server) emit(group netip.Prefix, list []emission) {
	for _, e := range list {
		if e.nonce == "" {
			s.lose()
			continue
		}
		s.record(e.nonce, group, e.at, e.tx)
	}
}

// release drops requests that were attributed to no page.
func (s *Server) release(list []emission) { s.drop(len(list)) }

func (s *Server) drop(n int) {
	s.mu.Lock()
	s.dropped += n
	s.mu.Unlock()
}

// lose drops a request for lack of a place to wait, and has the log say so.
func (s *Server) lose() {
	s.drop(1)
	s.losses.Add(1)
}

// record queues an observation for the writers: the STUN loop never waits for the store.
func (s *Server) record(nonce string, group netip.Prefix, at time.Time, data any) {
	obs, err := probe.Observe(probe.KindSTUN, probe.SignalICE, at, "", nonce, data)
	if err != nil {
		s.log.Error("stun: record observation", "instance", s.cfg.Instance, "err", err)
		return
	}
	if !s.share.Take(group) {
		s.lose()
		return
	}
	select {
	case s.queue <- queuedRecord{nonce: nonce, group: group, obs: obs, queued: s.cfg.Now()}:
	default:
		s.share.Release(group)
		s.lose() // the store is behind
	}
}

// recordingConn sits between a socket and the TURN server. It records the STUN requests it
// reads, and binds the TURN NONCE values the server hands out to the client address they were
// sent to (nonceBinder): requests with a NONCE issued to another address are not recorded and
// get 438 Stale Nonce. What is no STUN message, and what a client network sends past
// Config.MaxPerNetwork, goes no further.
type recordingConn struct {
	net.PacketConn
	srv   *Server
	label string
	buf   []byte // for one datagram; pion reads each socket in one goroutine
}

func (c *recordingConn) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, addr, err := c.read()
		if err != nil {
			return 0, nil, err
		}
		b := c.buf[:n]
		// A datagram of maxMessage bytes may be a longer one that the socket cut. pion takes none
		// that fills its buffer, p.
		if n >= maxMessage || !pionstun.IsMessage(b) || c.srv.rate.Count(probe.SourcePrefix(addr)) > c.srv.cfg.MaxPerNetwork {
			continue
		}
		if c.srv.nonces == nil {
			c.srv.received(c.label, b, addr)
			return copy(p, b), addr, nil
		}
		out, record := c.srv.nonces.inbound(b, c.label, addr.String())
		if record {
			c.srv.received(c.label, b, addr) // as the client sent it
		}
		return copy(p, out), addr, nil
	}
}

// read reads a datagram into buf. pion ends its loop at the first error, and nobody would learn
// that the probe is gone. So an error that may pass (on Windows, an ICMP port unreachable for an
// earlier answer) is tried again, with exponential backoff, and the end of the socket ends Serve.
func (c *recordingConn) read() (int, net.Addr, error) {
	for delay := 5 * time.Millisecond; ; delay = min(2*delay, time.Second) {
		n, addr, err := c.PacketConn.ReadFrom(c.buf)
		if err == nil {
			return n, addr, nil
		}
		if errors.Is(err, net.ErrClosed) {
			select {
			case c.srv.ended <- err:
			default:
			}
			return 0, nil, err
		}
		c.srv.log.Warn("stun: read", "instance", c.srv.cfg.Instance, "err", err, "retry", delay)
		time.Sleep(delay)
	}
}

func (c *recordingConn) WriteTo(b []byte, addr net.Addr) (int, error) {
	if c.srv.nonces != nil {
		if out, ok := c.srv.nonces.outbound(b, c.label, addr.String()); ok {
			if _, err := c.PacketConn.WriteTo(out, addr); err != nil {
				return 0, err
			}
			return len(b), nil
		}
	}
	return c.PacketConn.WriteTo(b, addr)
}
