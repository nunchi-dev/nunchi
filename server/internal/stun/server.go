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
	// nonces binds TURN NONCE values to the client address they were sent to; nil without a
	// Secret, when nothing authenticates.
	nonces *nonceBinder

	mu      sync.Mutex
	attr    *attributor
	labels  map[string]string // listener local address -> recorded probe address
	dropped int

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
	s := &Server{cfg: cfg, rec: rec, log: cfg.Logger, labels: map[string]string{}, queue: make(chan queuedRecord, recordQueue)}
	if s.log == nil {
		s.log = slog.Default()
	}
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
// requests still waiting for attribution. It returns nil after a clean shutdown.
func (s *Server) Serve(ctx context.Context, conns ...net.PacketConn) error {
	if len(conns) == 0 {
		return errors.New("stun: no sockets")
	}
	pcs := make([]turn.PacketConnConfig, 0, len(conns))
	s.mu.Lock()
	if s.attr != nil {
		s.mu.Unlock()
		return errors.New("stun: Serve called twice")
	}
	s.attr = newAttributor(s.cfg.HoldWindow, s.cfg.AttributionWindow)
	for _, c := range conns {
		label := s.probeAddr(c.LocalAddr())
		s.labels[c.LocalAddr().String()] = label
		pcs = append(pcs, turn.PacketConnConfig{
			PacketConn:        &recordingConn{PacketConn: c, srv: s, label: label},
			PermissionHandler: func(net.Addr, net.IP) bool { return false },
		})
	}
	s.mu.Unlock()

	quiet := logging.NewDefaultLoggerFactory()
	quiet.Writer = io.Discard
	tcfg := turn.ServerConfig{
		PacketConnConfigs: pcs,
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
		return fmt.Errorf("stun: start server: %w", err)
	}

	stop, written := make(chan struct{}), make(chan struct{})
	go s.writeRecords(stop, written)
	tick := time.NewTicker(s.cfg.HoldWindow / 4)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			err := ts.Close()
			s.emit(s.attr.drain())
			close(stop)
			<-written
			return err
		case <-tick.C:
			s.emit(s.attr.expire(s.cfg.Now()))
		}
	}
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

func (s *Server) label(local net.Addr) string {
	s.mu.Lock()
	l, ok := s.labels[local.String()]
	s.mu.Unlock()
	if ok {
		return l
	}
	return s.probeAddr(local)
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
	server := s.label(dst)
	_, nonce, err := ParseUsername(username)
	if !verdict || err != nil {
		s.drop(1)
		return
	}
	s.emit(s.attr.verified(server+"|"+src.String(), probe.SourcePrefix(src), nonce, username, now))
	s.record(nonce, now, Auth{
		Type:      TypeTURNAuth,
		Instance:  s.cfg.Instance,
		Transport: transportName(protocol),
		Server:    server,
		Client:    src.String(),
		Method:    method,
		Username:  username,
		Realm:     realm,
		Verdict:   verdict,
	})
}

func (s *Server) received(label string, b []byte, src net.Addr) {
	tx, ok := decodeTransaction(b, s.cfg.Instance, label, src.String())
	if !ok {
		return
	}
	s.emit(s.attr.packet(label+"|"+src.String(), probe.SourcePrefix(src), tx, s.cfg.Now()))
}

func (s *Server) emit(list []emission) {
	for _, e := range list {
		if e.nonce == "" {
			s.drop(1)
			continue
		}
		s.record(e.nonce, e.at, e.tx)
	}
}

func (s *Server) drop(n int) {
	s.mu.Lock()
	s.dropped += n
	s.mu.Unlock()
}

// record queues an observation for the writer: the STUN loop never waits for the store.
func (s *Server) record(nonce string, at time.Time, data any) {
	obs, err := probe.Observe(probe.KindSTUN, probe.SignalICE, at, "", nonce, data)
	if err != nil {
		s.log.Error("stun: record observation", "instance", s.cfg.Instance, "err", err)
		return
	}
	select {
	case s.queue <- queuedRecord{nonce: nonce, obs: obs, queued: s.cfg.Now()}:
	default:
		s.drop(1) // the store is behind
	}
}

func transportName(protocol string) string {
	switch protocol {
	case "UDP", "udp":
		return "udp"
	case "TCP", "tcp":
		return "tcp"
	}
	return protocol
}

// recordingConn sits between a socket and the TURN server. It records the STUN requests it
// reads, and binds the TURN NONCE values the server hands out to the client address they were
// sent to (nonceBinder): requests with a NONCE issued to another address are not recorded and
// get 438 Stale Nonce.
type recordingConn struct {
	net.PacketConn
	srv   *Server
	label string
}

func (c *recordingConn) ReadFrom(p []byte) (int, net.Addr, error) {
	n, addr, err := c.PacketConn.ReadFrom(p)
	if err != nil || n == 0 {
		return n, addr, err
	}
	if c.srv.nonces == nil {
		c.srv.received(c.label, p[:n], addr)
		return n, addr, nil
	}
	out, record := c.srv.nonces.inbound(p[:n], c.label, addr.String())
	if record {
		c.srv.received(c.label, p[:n], addr) // as the client sent it
	}
	return copy(p, out), addr, nil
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
