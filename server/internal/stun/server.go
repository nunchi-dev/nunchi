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
)

// DefaultRealm is the TURN realm used when Config.Realm is empty.
const DefaultRealm = "nunchi"

// Config configures one STUN/TURN probe instance.
type Config struct {
	// Instance labels every record, for example "a" or "b".
	Instance string
	// PublicIP is the address clients send to. It is recorded as the probe address when a
	// listener is bound to an unspecified address (0.0.0.0 or ::). Instances that take part in
	// NAT classification must have different public IPs.
	PublicIP netip.Addr
	// Realm is the TURN realm; DefaultRealm when empty.
	Realm string
	// Secret is the TURN REST shared secret (see Credentials). Without it the instance answers
	// STUN only and cannot attribute requests to sessions.
	Secret []byte
	// Sink receives every record.
	Sink probe.Sink
	// HoldWindow is how long an unauthenticated request waits for an authentication from the
	// same source before it is recorded unattributed (default 5 s).
	HoldWindow time.Duration
	// AttributionWindow is how long an authenticated source attributes later requests
	// (default 15 s: ICE gathering takes a few seconds, and a short window keeps a carrier-grade
	// NAT that reuses the mapped port for another subscriber from being misattributed).
	AttributionWindow time.Duration
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Server is a running STUN/TURN probe instance.
type Server struct {
	cfg    Config
	log    *slog.Logger
	turn   *turn.Server
	attr   *attributor
	labels map[string]string // listener local address -> recorded probe address

	stop chan struct{}
	done chan struct{}
	once sync.Once
}

// NewServer starts a probe on the given UDP sockets (typically one per port, e.g. 3478 and an
// alternate port used to detect port-dependent mapping). The server owns the sockets and closes
// them on Close.
func NewServer(cfg Config, conns ...net.PacketConn) (*Server, error) {
	if len(conns) == 0 {
		return nil, errors.New("stun: no listeners")
	}
	if cfg.Sink == nil {
		return nil, errors.New("stun: Config.Sink is nil")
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
	s := &Server{
		cfg:    cfg,
		log:    cfg.Logger,
		attr:   newAttributor(cfg.HoldWindow, cfg.AttributionWindow),
		labels: make(map[string]string, len(conns)),
		stop:   make(chan struct{}),
		done:   make(chan struct{}),
	}
	if s.log == nil {
		s.log = slog.Default()
	}

	pcs := make([]turn.PacketConnConfig, 0, len(conns))
	for _, c := range conns {
		label := s.probeAddr(c.LocalAddr())
		s.labels[c.LocalAddr().String()] = label
		pcs = append(pcs, turn.PacketConnConfig{
			PacketConn:        &recordingConn{PacketConn: c, srv: s, label: label},
			PermissionHandler: func(net.Addr, net.IP) bool { return false },
		})
	}
	quiet := logging.NewDefaultLoggerFactory()
	quiet.Writer = io.Discard
	tcfg := turn.ServerConfig{
		PacketConnConfigs: pcs,
		Realm:             cfg.Realm,
		LoggerFactory:     quiet,
		// Every authenticated Allocate is refused after it has been recorded: the probe never
		// relays traffic.
		QuotaHandler: func(string, string, net.Addr) bool { return false },
		EventHandler: turn.EventHandler{OnAuth: s.onAuth},
	}
	if len(cfg.Secret) > 0 {
		tcfg.AuthHandler = s.authenticate
	}
	ts, err := turn.NewServer(tcfg)
	if err != nil {
		return nil, fmt.Errorf("stun: start server: %w", err)
	}
	s.turn = ts
	go s.janitor()
	return s, nil
}

// Close stops the server, closes its sockets and records pending requests unattributed.
func (s *Server) Close() error {
	var err error
	s.once.Do(func() {
		close(s.stop)
		<-s.done
		err = s.turn.Close()
		s.emit(s.attr.drain())
	})
	return err
}

func (s *Server) janitor() {
	defer close(s.done)
	tick := time.NewTicker(s.cfg.HoldWindow / 4)
	defer tick.Stop()
	for {
		select {
		case <-s.stop:
			return
		case <-tick.C:
			s.emit(s.attr.expire(s.cfg.Now()))
		}
	}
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
	if l, ok := s.labels[local.String()]; ok {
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
	rec := Auth{
		Kind:      KindTURNAuth,
		At:        probe.Timestamp(now),
		Instance:  s.cfg.Instance,
		Transport: transportName(protocol),
		Server:    server,
		Client:    src.String(),
		Method:    method,
		Username:  username,
		Realm:     realm,
		Verdict:   verdict,
	}
	token := ""
	if verdict {
		if _, tok, err := ParseUsername(username); err == nil {
			token = tok
			s.emit(s.attr.verified(server+"|"+src.String(), tok, username, now))
		}
	}
	s.record(token, rec)
}

func (s *Server) received(label string, b []byte, src net.Addr) {
	now := s.cfg.Now()
	tx, ok := decodeTransaction(b, now, s.cfg.Instance, label, src.String())
	if !ok {
		return
	}
	s.emit(s.attr.packet(label+"|"+src.String(), tx, now))
}

func (s *Server) emit(list []emission) {
	for _, e := range list {
		s.record(e.token, e.tx)
	}
}

func (s *Server) record(token string, rec any) {
	obs, err := probe.NewObservation(token, probe.SignalICE, probe.FileSTUN, rec)
	if err == nil {
		err = s.cfg.Sink.Observe(context.Background(), obs)
	}
	if err != nil {
		s.log.Error("stun: record observation", "instance", s.cfg.Instance, "err", err)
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

// recordingConn hands every datagram to the TURN server unchanged and records the STUN
// requests among them.
type recordingConn struct {
	net.PacketConn
	srv   *Server
	label string
}

func (c *recordingConn) ReadFrom(p []byte) (int, net.Addr, error) {
	n, addr, err := c.PacketConn.ReadFrom(p)
	if err == nil && n > 0 {
		c.srv.received(c.label, p[:n], addr)
	}
	return n, addr, err
}
