package dnsauth

import (
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// DefaultProbeLabel is the label under the zone that holds probe names.
const DefaultProbeLabel = "r"

// DefaultFetchPath is the path of the resource the page loads from a probe name.
const DefaultFetchPath = "/r.gif"

// DefaultBudget bounds the queries one page nonce may add: its resolver's queries (A, AAAA,
// HTTPS, retries, other transports). Fetches have their own budget (DefaultFetchBudget).
var DefaultBudget = probe.Budget{Records: 48, Bytes: 96 << 10}

// DefaultSessionBudget bounds the queries all nonces of one session may add (a new nonce comes
// with every page): ten times a page's budget in records.
var DefaultSessionBudget = probe.Budget{Records: 512, Bytes: 1 << 20}

// maxQuerySize is the largest message accepted as a query. Real queries, even padded ones (RFC
// 8467), are a few hundred bytes; larger ones are ignored rather than stored.
const maxQuerySize = 4096

// maxOptionHex is the largest EDNS option value kept in hex beside the raw message; longer ones
// (padding) are recorded by size only.
const maxOptionHex = 64

// maxOptions is how many EDNS options a record lists beside the raw message. Resolvers send a
// handful; a 4 KiB query can carry a thousand, and listing them all took a record past the 32 KiB
// the store accepts (probe.MaxObservationBytes). The raw message keeps every option.
const maxOptions = 32

// DefaultMaxPerNetwork is how many queries of one network (an IPv4 /24 or IPv6 /48) get a whole
// answer over UDP in a minute. The source of a datagram is not proven, so past it the network gets
// truncated answers, which are no longer than their queries and send a resolver to TCP. There its
// address is proven, and its queries are counted apart: tcpFactor times as many are answered, and
// no flood with a resolver's forged addresses keeps it from them. A resolver asks a few times for
// each page.
const DefaultMaxPerNetwork = 6_000

const tcpFactor = 4

// An answer over UDP may be longer than its query, whose source may be forged, when a resolver needs
// all of it: the one for a probe name, the SOA that says how long there is nothing, and at most
// maxAddresses of a static name. It is at most maxRatio times as long.
const (
	maxRatio     = 3
	maxAddresses = 4
)

// tcpLifetime is the longest that a TCP connection stays open, whatever comes on it.
const tcpLifetime = 30 * time.Second

// Config configures the authoritative server.
type Config struct {
	// Instance labels every record, for example "ns1".
	Instance string
	// Listen is the UDP and TCP address Run binds, for example ":53".
	Listen string
	// Zone is the delegated zone, for example "probe.example.com".
	Zone string
	// ProbeLabel holds the probe names: [<label>.]<nonce label>-<tag>.<ProbeLabel>.<Zone>, where
	// <tag> is the nonce's DNS channel tag (probe.Tag). Default "r".
	ProbeLabel string
	// Key signs the channel tags (probe.ChannelKey of the probe secret); required. Only names
	// with a valid tag reach the store, so a nonce learnt elsewhere (from a TURN username, say)
	// cannot make DNS records, and the DNS name cannot be used on the other probe channels.
	Key []byte
	// NS lists the zone's name servers, relative to the zone or fully qualified. Default ns1.
	NS []string
	// Hostmaster is the SOA RNAME; hostmaster.<Zone> when empty.
	Hostmaster string
	// A and AAAA answer probe names; they point at the front server, which serves the fetch
	// handler (RegisterRoutes).
	A, AAAA []netip.Addr
	// Static holds fixed records, by name relative to the zone ("@" for the apex), for example
	// the name servers and the STUN instances.
	Static map[string][]netip.Addr
	// CNAME holds aliases of names outside the zone, by name relative to the zone. It is how a
	// certificate authority finds the DNS challenge of the zone's wildcard certificate.
	CNAME map[string]string
	// TTL of positive answers (default 60 s) and of negative answers through the SOA minimum.
	TTL uint32
	// FetchPath is the path RegisterRoutes serves on probe names (DefaultFetchPath when empty).
	FetchPath string
	// FetchPort is the port of the probe URLs (ProbeURL), where browsers reach the front server;
	// the default port of HTTPS when zero.
	FetchPort int
	// Budget bounds the queries one page nonce may add (DefaultBudget when zero).
	Budget probe.Budget
	// SessionBudget bounds the queries all nonces of one session may add together
	// (DefaultSessionBudget when zero).
	SessionBudget probe.Budget
	// FetchBudget and FetchSessionBudget bound the fetches one page nonce, and all nonces of one
	// session together, may add (DefaultFetchBudget and DefaultFetchSessionBudget when zero).
	// Fetches have budgets of their own, so queries, which anyone who saw the probe name can send,
	// cannot use up what the page's fetch needs.
	FetchBudget, FetchSessionBudget probe.Budget
	// MaxNonces and MaxSessions bound the nonces and sessions whose usage the module tracks
	// (probe.GateConfig; its defaults when zero).
	MaxNonces, MaxSessions int
	// Workers answer UDP queries for probe names, which need the store (default 16). Other names
	// are answered at once by the reading loop, so a slow store or a flood of random probe names
	// never delays the zone's static records.
	Workers int
	// MaxTCPConns bounds concurrent TCP connections (default 128), and MaxTCPPerNetwork those of
	// one network (default an eighth of them); more are closed at once.
	MaxTCPConns, MaxTCPPerNetwork int
	// MaxPerNetwork is how many UDP queries of one network get a whole answer in a minute
	// (DefaultMaxPerNetwork when zero).
	MaxPerNetwork int
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Server answers queries for one zone and records resolver probes.
type Server struct {
	cfg       Config
	rec       store.Recorder
	zone      string // lowercase FQDN
	probe     string // lowercase FQDN of the probe label
	static    map[string][]netip.Addr
	cname     map[string]string
	between   map[string]bool // names between the zone and one that it has, which have nothing
	ns        []string
	soa       *dns.SOA
	log       *slog.Logger
	gate      *probe.Gate // admits and records queries
	fetchGate *probe.Gate // admits and records fetches, within their own budgets
	refused   *refusedMarks
	markDelay time.Duration // before a failed mark is tried again; for tests
	slots     chan struct{} // TCP connection slots
	tcpShare  *probe.Share  // of the slots, by network
	jobShare  *probe.Share  // of the places in the queue of the UDP workers, by network
	rate      *probe.Rate   // of queries over UDP, by network, whose addresses may be forged
	rateTCP   *probe.Rate   // of queries over TCP, by network

	dropped atomic.Uint64 // UDP probe queries dropped because every worker was busy
	losses  *probe.Losses // the same, for the log

	mu     sync.Mutex
	closed bool
	pcs    []net.PacketConn
	lns    []net.Listener
	conns  map[net.Conn]struct{} // open TCP connections
	wg     sync.WaitGroup
}

// maxProbeName is the longest that a probe name is before its zone: the label of a nonce
// (probe.MaxNonceLen at most), the probe label and their dots.
const maxProbeName = 63 + 1 + 63 + 1

// CheckZone reports whether a zone is a domain name that leaves room for the probe names.
func CheckZone(zone string) error {
	if _, ok := dns.IsDomainName(zone); !ok || zone == "" || zone == "." || len(zone) > 253-maxProbeName {
		return fmt.Errorf("dnsauth: invalid zone %q", zone)
	}
	return nil
}

// New validates cfg and returns the module. It binds nothing until Run or Serve; the fetch
// handler works without the DNS sockets, so a front server can mount it while the name server
// runs elsewhere.
func New(cfg Config, rec store.Recorder) (*Server, error) {
	if rec == nil {
		return nil, errors.New("dnsauth: nil store.Recorder")
	}
	if err := CheckZone(cfg.Zone); err != nil {
		return nil, err
	}
	if len(cfg.Key) < probe.MinKeyLen {
		return nil, fmt.Errorf("dnsauth: Config.Key needs at least %d bytes", probe.MinKeyLen)
	}
	if cfg.ProbeLabel == "" {
		cfg.ProbeLabel = DefaultProbeLabel
	}
	if cfg.FetchPath == "" {
		cfg.FetchPath = DefaultFetchPath
	}
	if !strings.HasPrefix(cfg.FetchPath, "/") {
		return nil, fmt.Errorf("dnsauth: fetch path %q must start with /", cfg.FetchPath)
	}
	if cfg.TTL == 0 {
		cfg.TTL = 60
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if len(cfg.NS) == 0 {
		cfg.NS = []string{"ns1"}
	}
	if cfg.Budget == (probe.Budget{}) {
		cfg.Budget = DefaultBudget
	}
	if cfg.SessionBudget == (probe.Budget{}) {
		cfg.SessionBudget = DefaultSessionBudget
	}
	if cfg.FetchBudget == (probe.Budget{}) {
		cfg.FetchBudget = DefaultFetchBudget
	}
	if cfg.FetchSessionBudget == (probe.Budget{}) {
		cfg.FetchSessionBudget = DefaultFetchSessionBudget
	}
	if cfg.Workers <= 0 {
		cfg.Workers = 16
	}
	if cfg.MaxTCPConns <= 0 {
		cfg.MaxTCPConns = 128
	}
	if cfg.MaxTCPPerNetwork <= 0 {
		cfg.MaxTCPPerNetwork = max(1, cfg.MaxTCPConns/8)
	}
	if cfg.MaxPerNetwork <= 0 {
		cfg.MaxPerNetwork = DefaultMaxPerNetwork
	}
	s := &Server{cfg: cfg, rec: rec, log: cfg.Logger, static: map[string][]netip.Addr{}, cname: map[string]string{}, between: map[string]bool{}, slots: make(chan struct{}, cfg.MaxTCPConns),
		tcpShare: probe.NewShare(cfg.MaxTCPPerNetwork), jobShare: probe.NewShare(4 * cfg.Workers),
		rate: probe.NewRate(cfg.Now), rateTCP: probe.NewRate(cfg.Now),
		conns: map[net.Conn]struct{}{}}
	if s.log == nil {
		s.log = slog.Default()
	}
	s.losses = probe.NewLosses(func(n int) {
		s.log.Warn("dnsauth: queries were dropped: more came than the workers and the store could take", "instance", s.cfg.Instance, "count", n)
	})
	// The store numbers the DNS observations of a nonce and counts their resolver networks.
	if _, ok := rec.(store.SeriesRecorder); !ok {
		return nil, fmt.Errorf("dnsauth: %w", probe.ErrNoSeries)
	}
	s.refused, s.markDelay = newRefusedMarks(cfg.MaxNonces), markFirstRetry
	gate, err := probe.NewGate(rec, probe.GateConfig{Module: "dnsauth", Budget: cfg.Budget, Session: cfg.SessionBudget, MaxNonces: cfg.MaxNonces, MaxSessions: cfg.MaxSessions, Logger: s.log, Now: cfg.Now})
	if err != nil {
		return nil, fmt.Errorf("dnsauth: %w", err)
	}
	s.gate = gate
	fetchGate, err := probe.NewGate(rec, probe.GateConfig{Module: "dnsauth-fetch", Budget: cfg.FetchBudget, Session: cfg.FetchSessionBudget, MaxNonces: cfg.MaxNonces, MaxSessions: cfg.MaxSessions, Logger: s.log, Now: cfg.Now})
	if err != nil {
		return nil, fmt.Errorf("dnsauth: %w", err)
	}
	s.fetchGate = fetchGate
	s.zone = strings.ToLower(dns.Fqdn(cfg.Zone))
	s.probe = strings.ToLower(dns.Fqdn(cfg.ProbeLabel + "." + s.zone))
	for name, addrs := range cfg.Static {
		s.static[s.absolute(name)] = addrs
	}
	for name, target := range cfg.CNAME {
		alias, to := s.absolute(name), strings.ToLower(dns.Fqdn(target))
		_, named := dns.IsDomainName(alias)
		_, known := dns.IsDomainName(to)
		switch {
		case !named || alias == s.zone || !dns.IsSubDomain(s.zone, alias) || dns.IsSubDomain(alias, s.probe) || s.likeProbe(alias) || s.static[alias] != nil:
			return nil, fmt.Errorf("dnsauth: %q cannot be an alias: it has to be a name in the zone that has no other use", name)
		case !known || to == "." || dns.IsSubDomain(s.zone, to):
			return nil, fmt.Errorf("dnsauth: %q cannot be what %q stands for: it has to be a name outside the zone", target, name)
		}
		s.cname[alias] = to
	}
	for _, names := range [][]string{{"x." + s.probe}, slices.Collect(maps.Keys(s.static)), slices.Collect(maps.Keys(s.cname))} {
		for _, name := range names {
			for off, end := dns.NextLabel(name, 0); !end && len(name)-off > len(s.zone); off, end = dns.NextLabel(name, off) {
				s.between[name[off:]] = true
			}
		}
	}
	for _, n := range cfg.NS {
		s.ns = append(s.ns, s.absolute(n))
	}
	mbox := cfg.Hostmaster
	if mbox == "" {
		mbox = "hostmaster"
	}
	s.soa = &dns.SOA{
		Hdr:     dns.RR_Header{Name: s.zone, Rrtype: dns.TypeSOA, Class: dns.ClassINET, Ttl: cfg.TTL},
		Ns:      s.ns[0],
		Mbox:    s.absolute(mbox),
		Serial:  1,
		Refresh: 3600,
		Retry:   600,
		Expire:  86400,
		Minttl:  cfg.TTL,
	}
	return s, nil
}

// Name identifies the module.
func (s *Server) Name() string { return "dnsauth" }

// ProbeHost returns the probe name a page loads for nonce, without the trailing dot:
// <nonce label>-<tag>.<probe label>.<zone>, one label below the probe label, so that a wildcard
// certificate for *.<probe label>.<zone> covers it. ProbeURL adds the scheme and FetchTarget.
// ok is false when the label would exceed 63 characters.
func (s *Server) ProbeHost(nonce string) (string, bool) {
	label, ok := probe.Label(nonce)
	if !ok {
		return "", false
	}
	label = probe.Token(label, probe.Tag(s.cfg.Key, probe.ChannelDNS, nonce))
	if len(label) > 63 {
		return "", false
	}
	return label + "." + strings.TrimSuffix(s.probe, "."), true
}

// IsProbeHost reports whether a host name, without its port, is the probe label or a name below
// it, which no page but the probe's may use (see nunchi-server).
func (s *Server) IsProbeHost(host string) bool {
	return dns.IsSubDomain(s.probe, strings.ToLower(dns.Fqdn(host)))
}

func (s *Server) absolute(name string) string {
	switch {
	case name == "@" || name == "":
		return s.zone
	case strings.HasSuffix(name, "."):
		return strings.ToLower(name)
	default:
		return strings.ToLower(name) + "." + s.zone
	}
}

// Run binds Config.Listen over UDP and TCP and serves until ctx is cancelled.
func (s *Server) Run(ctx context.Context) error {
	if s.cfg.Listen == "" {
		return errors.New("dnsauth: Config.Listen is empty")
	}
	pc, ln, err := Listen(s.cfg.Listen)
	if err != nil {
		return fmt.Errorf("dnsauth: %w", err)
	}
	return s.Serve(ctx, pc, ln)
}

// Listen binds UDP and TCP on the same port, as DNS needs. With port 0 the system picks a port
// for one of them, which the other may not have: then it tries again, with the other first in
// turn, since a system can reserve whole ranges of the ports of one (Windows does).
func Listen(addr string) (net.PacketConn, net.Listener, error) {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, nil, err
	}
	for attempt := 1; ; attempt++ {
		pc, ln, err := listenBoth(addr, attempt%2 == 0)
		if err == nil || port != "0" || attempt == 10 {
			return pc, ln, err
		}
	}
}

func listenBoth(addr string, tcpFirst bool) (pc net.PacketConn, ln net.Listener, err error) {
	if tcpFirst {
		if ln, err = net.Listen("tcp", addr); err != nil {
			return nil, nil, err
		}
		addr = ln.Addr().String()
	}
	if pc, err = net.ListenPacket("udp", addr); err != nil {
		if ln != nil {
			_ = ln.Close()
		}
		return nil, nil, err
	}
	if ln == nil {
		if ln, err = net.Listen("tcp", pc.LocalAddr().String()); err != nil {
			_ = pc.Close()
			return nil, nil, err
		}
	}
	return pc, ln, nil
}

// Serve answers queries on pc and ln (either may be nil) until ctx is cancelled, then closes
// them. It returns nil after a clean shutdown.
func (s *Server) Serve(ctx context.Context, pc net.PacketConn, ln net.Listener) error {
	errs := make(chan error, 2)
	if pc != nil {
		go func() { errs <- s.serveUDP(pc) }()
	}
	if ln != nil {
		go func() { errs <- s.serveTCP(ln) }()
	}
	var err error
	select {
	case <-ctx.Done():
	case err = <-errs:
	}
	err = errors.Join(err, s.shutdown())
	s.losses.Flush()
	return err
}

type udpQuery struct {
	q       query
	raw     []byte
	src     net.Addr
	network netip.Prefix // of src
	at      time.Time    // when it arrived
}

func (s *Server) serveUDP(pc net.PacketConn) error {
	if !s.track(pc, nil) {
		return net.ErrClosed
	}
	defer s.wg.Done()
	jobs := make(chan udpQuery, 16*s.cfg.Workers)
	defer close(jobs)
	for range s.cfg.Workers {
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			for j := range jobs {
				s.jobShare.Release(j.network)
				if s.isClosed() {
					continue // shutting down: drop what is queued
				}
				out, mark := s.respond(j.q, j.raw, j.src, pc.LocalAddr(), "udp", j.at)
				s.writeUDP(pc, j.src, out)
				mark() // after the answer is on its way
			}
		}()
	}
	buf := make([]byte, 65535)
	var backoff time.Duration
	for {
		n, src, err := pc.ReadFrom(buf)
		if err != nil {
			if s.isClosed() || errors.Is(err, net.ErrClosed) {
				return nil
			}
			// A transient error (on Windows, an ICMP port unreachable for an earlier answer) must
			// not take the zone down.
			backoff = s.retry("read udp", err, backoff)
			continue
		}
		backoff = 0
		at := s.cfg.Now() // a record carries the time its query arrived, not when a worker got to it
		if n > maxQuerySize {
			continue
		}
		network := probe.SourcePrefix(src)
		raw := slices.Clone(buf[:n])
		q, ok := parseQuery(raw)
		if !ok {
			continue // it counts for nothing: whoever forges an address has to send queries from it
		}
		if s.rate.Count(network) > s.cfg.MaxPerNetwork {
			s.writeUDP(pc, src, truncated(q))
			continue
		}
		if _, ok := s.queryNonce(q); !ok {
			out, _ := s.respond(q, raw, src, pc.LocalAddr(), "udp", at) // nothing to record here
			s.writeUDP(pc, src, out)
			continue
		}
		if !s.jobShare.Take(network) {
			s.drop()
			continue
		}
		select {
		case jobs <- udpQuery{q: q, raw: raw, src: src, network: network, at: at}:
		default:
			// Every worker is busy (slow store or flood): drop it; the resolver retries.
			s.jobShare.Release(network)
			s.drop()
		}
	}
}

// drop notes that a query found no worker.
func (s *Server) drop() {
	s.dropped.Add(1)
	s.losses.Add(1)
}

// truncated is an answer that tells a resolver to ask again over TCP: the question alone, so it is
// no longer than the query, whose question is not compressed. It is nil for what no resolver sends.
func truncated(q query) []byte {
	if q.Opcode != dns.OpcodeQuery || len(q.Question) != 1 {
		return nil
	}
	resp := new(dns.Msg)
	resp.SetReply(q.Msg)
	resp.Truncated = true
	if q.IsEdns0() != nil {
		opt := &dns.OPT{Hdr: dns.RR_Header{Name: ".", Rrtype: dns.TypeOPT}}
		opt.SetUDPSize(1232)
		resp.Extra = []dns.RR{opt}
	}
	out, err := resp.Pack()
	if err != nil {
		return nil
	}
	return out
}

func (s *Server) writeUDP(pc net.PacketConn, to net.Addr, resp []byte) {
	if resp == nil {
		return
	}
	if _, err := pc.WriteTo(resp, to); err != nil {
		s.log.Debug("dnsauth: write udp", "err", err)
	}
}

// retry logs a transient socket error and sleeps with exponential backoff (5 ms to 1 s), as
// net/http does for Accept errors. It returns the next delay.
func (s *Server) retry(op string, err error, delay time.Duration) time.Duration {
	if delay == 0 {
		delay = 5 * time.Millisecond
	} else {
		delay = min(2*delay, time.Second)
	}
	s.log.Warn("dnsauth: "+op, "err", err, "retry", delay)
	time.Sleep(delay)
	return delay
}

// Dropped returns how many UDP queries for probe names were dropped because every worker was
// busy, and how many observations were not recorded: queries and fetches over their budgets and
// queries from more resolver networks than the store records a nonce's queries from.
func (s *Server) Dropped() (queries, observations uint64) {
	return s.dropped.Load(), s.gate.Dropped() + s.fetchGate.Dropped()
}

func (s *Server) serveTCP(l net.Listener) error {
	if !s.track(nil, l) {
		return net.ErrClosed
	}
	defer s.wg.Done()
	var backoff time.Duration
	for {
		c, err := l.Accept()
		if err != nil {
			if s.isClosed() || errors.Is(err, net.ErrClosed) {
				return nil
			}
			// EMFILE and friends are temporary: back off instead of stopping the zone (and, in
			// nunchi-probes, every other module).
			backoff = s.retry("accept tcp", err, backoff)
			continue
		}
		backoff = 0
		network := probe.SourcePrefix(c.RemoteAddr())
		if !s.tcpShare.Take(network) {
			_ = c.Close()
			continue
		}
		select {
		case s.slots <- struct{}{}:
		default:
			s.tcpShare.Release(network)
			_ = c.Close() // over MaxTCPConns
			continue
		}
		if !s.hold(c) {
			_ = c.Close()
			return nil
		}
		go func() {
			defer s.wg.Done()
			defer func() { <-s.slots }()
			defer s.tcpShare.Release(network)
			defer s.forget(c)
			s.serveConn(c)
		}()
	}
}

// hold notes an open TCP connection, which a shutdown closes, unless one is under way.
func (s *Server) hold(c net.Conn) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	s.conns[c] = struct{}{}
	s.wg.Add(1)
	return true
}

func (s *Server) forget(c net.Conn) {
	s.mu.Lock()
	delete(s.conns, c)
	s.mu.Unlock()
}

func (s *Server) serveConn(c net.Conn) {
	defer c.Close()
	const maxQueries = 64
	network := probe.SourcePrefix(c.RemoteAddr())
	var lenBuf [2]byte
	end := time.Now().Add(tcpLifetime)
	for range maxQueries {
		deadline := time.Now().Add(10 * time.Second)
		if deadline.After(end) {
			deadline = end
		}
		_ = c.SetDeadline(deadline)
		if _, err := io.ReadFull(c, lenBuf[:]); err != nil {
			return
		}
		size := int(binary.BigEndian.Uint16(lenBuf[:]))
		if size > maxQuerySize {
			return
		}
		msg := make([]byte, size)
		if _, err := io.ReadFull(c, msg); err != nil {
			return
		}
		at := s.cfg.Now()
		if s.rateTCP.Count(network) > tcpFactor*s.cfg.MaxPerNetwork {
			return
		}
		q, ok := parseQuery(msg)
		if !ok {
			return
		}
		resp, mark := s.respond(q, msg, c.RemoteAddr(), c.LocalAddr(), "tcp", at)
		if resp == nil {
			return
		}
		out := binary.BigEndian.AppendUint16(make([]byte, 0, 2+len(resp)), uint16(len(resp)))
		_, err := c.Write(append(out, resp...))
		mark() // after the answer is on its way
		if err != nil {
			return
		}
	}
}

func (s *Server) track(pc net.PacketConn, l net.Listener) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return false
	}
	if pc != nil {
		s.pcs = append(s.pcs, pc)
	}
	if l != nil {
		s.lns = append(s.lns, l)
	}
	s.wg.Add(1)
	return true
}

func (s *Server) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

// shutdown closes the sockets being served and waits for their loops.
func (s *Server) shutdown() error {
	s.mu.Lock()
	s.closed = true
	var errs []error
	for _, pc := range s.pcs {
		if err := pc.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
			errs = append(errs, err)
		}
	}
	for _, l := range s.lns {
		if err := l.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
			errs = append(errs, err)
		}
	}
	for c := range s.conns {
		_ = c.Close() // one may wait for its next query
	}
	s.mu.Unlock()
	s.wg.Wait()
	return errors.Join(errs...)
}

// queryNonce returns the nonce of a resolver probe query: a single IN query for a name below the
// probe label with a valid DNS tag. Answering it asks the store; answering others does not.
func (s *Server) queryNonce(q query) (string, bool) {
	if q.Opcode != dns.OpcodeQuery || len(q.Question) != 1 || q.Question[0].Qclass != dns.ClassINET {
		return "", false
	}
	return s.nonceOf(strings.ToLower(q.Question[0].Name))
}

// respond returns the answer to a parsed query that arrived at at, and records the query of a
// resolver probe. The record comes first, since the answer brings the page's fetch: the store has
// numbered the query when the fetch reaches it, through whatever instance (Query.Seq). A store that
// is slow or fails holds the answer up for no longer than the gate lets a store call take. Callers
// run mark once the answer is sent: it marks a probe whose query went unrecorded, and otherwise
// does nothing.
func (s *Server) respond(q query, raw []byte, src, dst net.Addr, transport string, at time.Time) (out []byte, mark func()) {
	mark = func() {}
	resp := new(dns.Msg)
	resp.SetReply(q.Msg)
	resp.Authoritative = true
	resp.RecursionAvailable = false

	var nonce, unsure string
	switch {
	case q.Opcode != dns.OpcodeQuery:
		resp.SetRcode(q.Msg, dns.RcodeNotImplemented)
		resp.Authoritative = false
	case len(q.Question) != 1:
		resp.SetRcode(q.Msg, dns.RcodeFormatError)
		resp.Authoritative = false
	default:
		nonce, unsure = s.answer(q.Msg, resp)
	}
	s.addEDNS(q.Msg, resp)

	maxSize := dns.MinMsgSize
	if opt := q.IsEdns0(); opt != nil {
		maxSize = int(min(max(opt.UDPSize(), dns.MinMsgSize), 1232))
	}
	if transport == "tcp" {
		maxSize = dns.MaxMsgSize
	}
	resp.Truncate(maxSize)
	resp.Compress = true // Truncate turns it off when it finds room
	out, err := resp.Pack()
	if err == nil && transport == "udp" && len(out) > len(raw) && !whole(resp, nonce != "", float64(len(out))/float64(len(raw))) {
		out = truncated(q)
	}
	if err != nil {
		s.log.Error("dnsauth: pack response", "err", err)
		return nil, mark
	}
	switch {
	case nonce != "":
		record := newQuery(s.cfg.Instance, transport, src, dst, q, raw, resp.Rcode)
		if s.isServiceName(record.QName) {
			// It is evidence too, but none of the probe's queries: a number of theirs that another
			// name had would look like one that is missing.
			record.Type = "service-query"
			s.record(context.Background(), s.gate, nonce, at, "", record, serviceSeries(src))
			break
		}
		switch s.record(context.Background(), s.gate, nonce, at, "", record, querySeries(src)) {
		case probe.Refused, probe.Failed:
			mark = func() { s.markRefused(nonce, at) }
		}
	case unsure != "":
		mark = func() { s.markRefused(unsure, at) }
	}
	return out, mark
}

// whole reports whether an answer over UDP goes out as it is, though it is ratio times as long as its
// query. Otherwise it is truncated, so that a resolver asks again over TCP.
func whole(resp *dns.Msg, forProbe bool, ratio float64) bool {
	if ratio > maxRatio {
		return false
	}
	return forProbe || len(resp.Answer) <= maxAddresses && !slices.ContainsFunc(resp.Answer, func(rr dns.RR) bool {
		t := rr.Header().Rrtype
		return t != dns.TypeA && t != dns.TypeAAAA
	})
}

// answer fills resp for the single question. It returns the page nonce when the name is a
// resolver probe that should be recorded or, as unsure, the nonce of a probe name that the store
// failed to judge.
func (s *Server) answer(q, resp *dns.Msg) (nonce, unsure string) {
	question := q.Question[0]
	name := strings.ToLower(question.Name)
	if question.Qclass != dns.ClassINET || !dns.IsSubDomain(s.zone, name) {
		resp.SetRcode(q, dns.RcodeRefused)
		resp.Authoritative = false
		return "", ""
	}
	ttl := s.cfg.TTL
	switch {
	case name == s.zone:
		switch question.Qtype {
		case dns.TypeSOA:
			resp.Answer = append(resp.Answer, s.soa)
		case dns.TypeNS:
			for _, ns := range s.ns {
				resp.Answer = append(resp.Answer, &dns.NS{
					Hdr: dns.RR_Header{Name: question.Name, Rrtype: dns.TypeNS, Class: dns.ClassINET, Ttl: ttl},
					Ns:  ns,
				})
			}
		default:
			resp.Answer = addressRRs(question, s.static[name], ttl)
		}
	case s.static[name] != nil:
		resp.Answer = addressRRs(question, s.static[name], ttl)
	case s.cname[name] != "":
		resp.Answer = []dns.RR{&dns.CNAME{Hdr: dns.RR_Header{Name: question.Name, Rrtype: dns.TypeCNAME, Class: dns.ClassINET, Ttl: ttl}, Target: s.cname[name]}}
	case s.between[name]:
		// The probe label (and anything between a name and the zone) is an empty non-terminal: it
		// must answer NODATA, not NXDOMAIN, or a resolver that minimises query names (RFC 9156)
		// would stop before it reaches the probe name (RFC 8020).
	default:
		nonce, err := s.probeNonce(name)
		switch {
		case err != nil:
			// The store cannot say whether the page may still probe. SERVFAIL has the resolver
			// ask again, where it would keep NXDOMAIN.
			resp.SetRcode(q, dns.RcodeServerFailure)
			return "", nonce
		case nonce == "":
			resp.SetRcode(q, dns.RcodeNameError)
			resp.Ns = append(resp.Ns, s.soa)
			return "", ""
		}
		var addrs []netip.Addr
		addrs = append(addrs, s.cfg.A...)
		addrs = append(addrs, s.cfg.AAAA...)
		resp.Answer = addressRRs(question, addrs, ttl)
		if len(resp.Answer) == 0 {
			resp.Ns = append(resp.Ns, s.soa)
		}
		return nonce, ""
	}
	if len(resp.Answer) == 0 {
		resp.Ns = append(resp.Ns, s.soa)
	}
	return "", ""
}

// likeProbe reports whether a name has the form of a probe name, whatever its nonce and tag.
func (s *Server) likeProbe(name string) bool {
	rest, ok := strings.CutSuffix(name, "."+s.probe)
	head, _, tagged := probe.SplitToken(rest[strings.LastIndexByte(rest, '.')+1:])
	_, nonce := probe.NonceFromLabel(head)
	return ok && tagged && nonce
}

// isServiceName reports whether the name of a query with a nonce is _<port>._https.<probe name>:
// a browser's question about the service at the port of a URL (RFC 9460, section 2.3). Nor is
// _https.<probe name> the probe's: a resolver that minimises query names asks for it on its way.
func (s *Server) isServiceName(name string) bool {
	labels := strings.Split(strings.TrimSuffix(strings.ToLower(name), "."+s.probe), ".")
	if len(labels) == 2 && labels[0] == "_https" {
		return true
	}
	if len(labels) != 3 || labels[1] != "_https" {
		return false
	}
	port, ok := strings.CutPrefix(labels[0], "_")
	n, err := strconv.ParseUint(port, 10, 16)
	return ok && err == nil && strconv.FormatUint(n, 10) == port
}

// nonceOf extracts the page nonce from [<label>.]<nonce label>-<tag>.<probe label>.<zone> and
// checks its DNS channel tag; names without a valid tag are no probe names.
func (s *Server) nonceOf(name string) (string, bool) {
	rest, ok := strings.CutSuffix(name, "."+s.probe)
	if !ok || rest == "" {
		return "", false
	}
	labels := strings.Split(rest, ".")
	head, tag, ok := probe.SplitToken(labels[len(labels)-1])
	if !ok {
		return "", false
	}
	nonce, ok := probe.NonceFromLabel(head)
	if !ok || !probe.CheckTag(s.cfg.Key, probe.ChannelDNS, nonce, tag) {
		return "", false
	}
	return nonce, true
}

// probeNonce returns the page nonce of a probe name when it may still add evidence: fresh and
// not consumed, as the gate's ProbeNonce says. It returns "" for other names, which get NXDOMAIN
// and are not recorded, and the nonce with an error when the store fails. The gate caches
// verdicts briefly and bounds every store call.
func (s *Server) probeNonce(name string) (string, error) {
	nonce, ok := s.nonceOf(name)
	if !ok {
		return "", nil
	}
	admitted, err := s.gate.Admitted(context.Background(), nonce)
	if err == nil && !admitted {
		return "", nil
	}
	return nonce, err
}

func addressRRs(question dns.Question, addrs []netip.Addr, ttl uint32) []dns.RR {
	var out []dns.RR
	hdr := func(t uint16) dns.RR_Header {
		return dns.RR_Header{Name: question.Name, Rrtype: t, Class: dns.ClassINET, Ttl: ttl}
	}
	for _, a := range addrs {
		a = a.Unmap()
		switch {
		case question.Qtype == dns.TypeA && a.Is4():
			out = append(out, &dns.A{Hdr: hdr(dns.TypeA), A: a.AsSlice()})
		case question.Qtype == dns.TypeAAAA && a.Is6():
			out = append(out, &dns.AAAA{Hdr: hdr(dns.TypeAAAA), AAAA: a.AsSlice()})
		}
	}
	return out
}

// addEDNS answers EDNS queries with EDNS, echoing ECS, once, with scope 0: the answers do not depend
// on the client subnet, so resolvers may cache them for everyone (RFC 7871, section 7.2.1).
func (s *Server) addEDNS(q, resp *dns.Msg) {
	opt := q.IsEdns0()
	if opt == nil {
		return
	}
	if opt.Version() != 0 {
		resp.Answer, resp.Ns = nil, nil
		resp.Rcode = dns.RcodeBadVers
	}
	out := &dns.OPT{Hdr: dns.RR_Header{Name: ".", Rrtype: dns.TypeOPT}}
	out.SetUDPSize(1232)
	for _, o := range opt.Option {
		if ecs, ok := o.(*dns.EDNS0_SUBNET); ok {
			out.Option = append(out.Option, &dns.EDNS0_SUBNET{
				Code:          dns.EDNS0SUBNET,
				Family:        ecs.Family,
				SourceNetmask: ecs.SourceNetmask,
				SourceScope:   0,
				Address:       ecs.Address,
			})
			break
		}
	}
	resp.Extra = append(resp.Extra, out)
}

// record stores data as a "dns" observation of nonce through g, the gate of its kind (queries or
// fetches), in the store's series of the nonce's DNS observations, and says whether it was stored.
func (s *Server) record(ctx context.Context, g *probe.Gate, nonce string, at time.Time, connID string, data any, series probe.Series) probe.Outcome {
	obs, err := probe.Observe(probe.KindDNS, probe.SignalDNS, at, connID, nonce, data)
	if err != nil {
		s.log.Error("dnsauth: record observation", "instance", s.cfg.Instance, "err", err)
		return probe.Failed
	}
	obs.Minor = series.Name == seriesService
	return g.RecordInSeries(ctx, nonce, obs, series)
}

// Query is one resolver query for a probe name: the data of a "dns" observation with type
// "query" or, when it asks about a service there, "service-query", whose Seq counts apart. The
// observation's time is when the query arrived.
type Query struct {
	Type     string `json:"type"`
	Instance string `json:"instance"`
	// Seq is the query's place, from 1, among the DNS observations (queries and fetches) of its
	// nonce, in the order the evidence store took them: the store writes it (seriesDNS), one
	// numbering for all instances that neither a restart nor anything a client sends can reset.
	// The server leaves it zero. DNS observations are not authenticated: the name travels in
	// plaintext, so the visitor's resolver, and anyone who sees the query on its way, can send
	// more queries for it, with any ECS, until the nonce closes. Those reach the store after the
	// visitor's own queries, so the first ones weigh most, and a nonce whose queries came from
	// several resolver networks says nothing certain about the visitor's resolver. A nonce's
	// queries are recorded from at most 8 resolver networks, at all instances together.
	Seq       int    `json:"seq,omitempty"`
	Transport string `json:"transport"`
	// Resolver is the query's source address: the resolver (or its egress) that asked.
	Resolver string `json:"resolver"`
	Server   string `json:"server"`
	ID       uint16 `json:"id"`
	Opcode   int    `json:"opcode"`
	Flags    Flags  `json:"flags"`
	// QName is the query name exactly as received, including its letter case.
	QName  string `json:"qname"`
	QType  uint16 `json:"qtype"`
	QClass uint16 `json:"qclass"`
	EDNS   *EDNS  `json:"edns"`
	// Rcode is the response code the probe answered with.
	Rcode int `json:"rcode"`
	// Raw is the query message exactly as received, base64.
	Raw string `json:"raw"`
}

// Flags are the header flags of a query.
type Flags struct {
	RD bool `json:"rd"`
	CD bool `json:"cd"`
	AD bool `json:"ad"`
	Z  bool `json:"z"`
}

// EDNS is the query's OPT record.
type EDNS struct {
	Version uint8  `json:"version"`
	UDPSize uint16 `json:"udpSize"`
	DO      bool   `json:"do"`
	// FlagBits holds the 16 EDNS flag bits (DO is the top bit).
	FlagBits uint16 `json:"flagBits"`
	// Options lists the options in wire order, at most the first 32.
	Options []EDNSOption `json:"options"`
	// OptionCount is the number of options in the query when Options does not list them all.
	OptionCount int `json:"optionCount,omitempty"`
}

// EDNSOption is one EDNS option in wire order.
type EDNSOption struct {
	Code uint16 `json:"code"`
	// Size is the length of the option value.
	Size int `json:"size"`
	// Data is the option value in hex, for values up to 64 bytes; longer ones (padding) are in
	// the raw message only.
	Data string `json:"data,omitempty"`
	// ECS is the decoded client-subnet option (code 8), for convenience.
	ECS *ECS `json:"ecs,omitempty"`
}

// ECS is a decoded EDNS client-subnet option (RFC 7871).
type ECS struct {
	Family       uint16 `json:"family"`
	SourcePrefix uint8  `json:"sourcePrefix"`
	ScopePrefix  uint8  `json:"scopePrefix"`
	Address      string `json:"address"`
}

func newQuery(instance, transport string, src, dst net.Addr, q query, raw []byte, rcode int) Query {
	question := q.Question[0]
	rec := Query{
		Type:      "query",
		Instance:  instance,
		Transport: transport,
		Resolver:  src.String(),
		Server:    dst.String(),
		ID:        q.Id,
		Opcode:    q.Opcode,
		Flags:     Flags{RD: q.RecursionDesired, CD: q.CheckingDisabled, AD: q.AuthenticatedData, Z: q.Zero},
		QName:     question.Name,
		QType:     question.Qtype,
		QClass:    question.Qclass,
		Rcode:     rcode,
		Raw:       base64.StdEncoding.EncodeToString(raw),
	}
	if opt := q.IsEdns0(); opt != nil {
		e := &EDNS{
			Version:  opt.Version(),
			UDPSize:  opt.UDPSize(),
			DO:       opt.Do(),
			FlagBits: uint16(opt.Hdr.Ttl),
			Options:  []EDNSOption{},
		}
		data := optionData(opt)
		if q.options > maxOptions {
			e.OptionCount = q.options
		}
		for i, o := range opt.Option {
			eo := EDNSOption{Code: o.Option()}
			if i < len(data) {
				eo.Size = len(data[i])
				if len(data[i]) <= maxOptionHex {
					eo.Data = hex.EncodeToString(data[i])
				}
			}
			if ecs, ok := o.(*dns.EDNS0_SUBNET); ok {
				eo.ECS = &ECS{
					Family:       ecs.Family,
					SourcePrefix: ecs.SourceNetmask,
					ScopePrefix:  ecs.SourceScope,
					Address:      ecs.Address.String(),
				}
			}
			e.Options = append(e.Options, eo)
		}
		rec.EDNS = e
	}
	return rec
}

// optionData returns the wire value of every EDNS option of opt, in order. dns.EDNS0 does not
// export its encoder, so the OPT record is packed and its RDATA split into options.
func optionData(opt *dns.OPT) [][]byte {
	buf := make([]byte, dns.Len(opt)+16)
	end, err := dns.PackRR(opt, buf, 0, nil, false)
	if err != nil {
		return nil
	}
	// Root name (1) + type (2) + class (2) + TTL (4) + RDLENGTH (2).
	rdata := buf[11:end]
	var out [][]byte
	for len(rdata) >= 4 {
		n := int(binary.BigEndian.Uint16(rdata[2:4]))
		if len(rdata) < 4+n {
			break
		}
		out = append(out, rdata[4:4+n])
		rdata = rdata[4+n:]
	}
	return out
}
