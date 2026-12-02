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
	"net"
	"net/netip"
	"strings"
	"sync"
	"time"

	"github.com/miekg/dns"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// DefaultProbeLabel is the label under the zone that holds probe names.
const DefaultProbeLabel = "r"

// DefaultFetchPath is the path of the resource the page loads from a probe name.
const DefaultFetchPath = "/r.gif"

// Config configures the authoritative server.
type Config struct {
	// Instance labels every record, for example "ns1".
	Instance string
	// Listen is the UDP and TCP address Run binds, for example ":53".
	Listen string
	// Zone is the delegated zone, for example "probe.example.com".
	Zone string
	// ProbeLabel holds the probe names: [<label>.]<nonce label>.<ProbeLabel>.<Zone>. Default "r".
	ProbeLabel string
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
	// TTL of positive answers (default 60 s) and of negative answers through the SOA minimum.
	TTL uint32
	// FetchPath is the path RegisterRoutes serves on probe names (DefaultFetchPath when empty).
	FetchPath string
	// Logger receives operational errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Server answers queries for one zone and records resolver probes.
type Server struct {
	cfg    Config
	rec    store.Recorder
	zone   string // lowercase FQDN
	probe  string // lowercase FQDN of the probe label
	static map[string][]netip.Addr
	ns     []string
	soa    *dns.SOA
	log    *slog.Logger

	mu     sync.Mutex
	closed bool
	pcs    []net.PacketConn
	lns    []net.Listener
	wg     sync.WaitGroup
}

// New validates cfg and returns the module. It binds nothing until Run or Serve; the fetch
// handler works without the DNS sockets, so a front server can mount it while the name server
// runs elsewhere.
func New(cfg Config, rec store.Recorder) (*Server, error) {
	if rec == nil {
		return nil, errors.New("dnsauth: nil store.Recorder")
	}
	if _, ok := dns.IsDomainName(cfg.Zone); !ok || cfg.Zone == "" || cfg.Zone == "." {
		return nil, fmt.Errorf("dnsauth: invalid zone %q", cfg.Zone)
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
	s := &Server{cfg: cfg, rec: rec, log: cfg.Logger, static: map[string][]netip.Addr{}}
	if s.log == nil {
		s.log = slog.Default()
	}
	s.zone = strings.ToLower(dns.Fqdn(cfg.Zone))
	s.probe = strings.ToLower(dns.Fqdn(cfg.ProbeLabel + "." + s.zone))
	for name, addrs := range cfg.Static {
		s.static[s.absolute(name)] = addrs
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
// <nonce label>.<probe label>.<zone>, one label below the probe label, so that a wildcard
// certificate for *.<probe label>.<zone> covers it. The front server adds the scheme and
// Config.FetchPath.
func (s *Server) ProbeHost(nonce string) (string, bool) {
	label, ok := probe.Label(nonce)
	if !ok {
		return "", false
	}
	return label + "." + strings.TrimSuffix(s.probe, "."), true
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
	pc, err := net.ListenPacket("udp", s.cfg.Listen)
	if err != nil {
		return fmt.Errorf("dnsauth: listen udp: %w", err)
	}
	ln, err := net.Listen("tcp", pc.LocalAddr().String())
	if err != nil {
		_ = pc.Close()
		return fmt.Errorf("dnsauth: listen tcp: %w", err)
	}
	return s.Serve(ctx, pc, ln)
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
	return errors.Join(err, s.shutdown())
}

func (s *Server) serveUDP(pc net.PacketConn) error {
	if !s.track(pc, nil) {
		return net.ErrClosed
	}
	defer s.wg.Done()
	buf := make([]byte, 65535)
	for {
		n, src, err := pc.ReadFrom(buf)
		if err != nil {
			if s.isClosed() {
				return nil
			}
			return err
		}
		if resp := s.handle(buf[:n], src, pc.LocalAddr(), "udp"); resp != nil {
			if _, err := pc.WriteTo(resp, src); err != nil {
				s.log.Debug("dnsauth: write udp", "err", err)
			}
		}
	}
}

func (s *Server) serveTCP(l net.Listener) error {
	if !s.track(nil, l) {
		return net.ErrClosed
	}
	defer s.wg.Done()
	for {
		c, err := l.Accept()
		if err != nil {
			if s.isClosed() {
				return nil
			}
			return err
		}
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.serveConn(c)
		}()
	}
}

func (s *Server) serveConn(c net.Conn) {
	defer c.Close()
	const maxQueries = 64
	var lenBuf [2]byte
	for range maxQueries {
		_ = c.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err := io.ReadFull(c, lenBuf[:]); err != nil {
			return
		}
		msg := make([]byte, binary.BigEndian.Uint16(lenBuf[:]))
		if _, err := io.ReadFull(c, msg); err != nil {
			return
		}
		resp := s.handle(msg, c.RemoteAddr(), c.LocalAddr(), "tcp")
		if resp == nil {
			return
		}
		out := binary.BigEndian.AppendUint16(make([]byte, 0, 2+len(resp)), uint16(len(resp)))
		if _, err := c.Write(append(out, resp...)); err != nil {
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
	s.mu.Unlock()
	s.wg.Wait()
	return errors.Join(errs...)
}

// handle answers one query and records it when it is a resolver probe. It returns nil when the
// message deserves no answer (not a query, unparseable).
func (s *Server) handle(raw []byte, src, dst net.Addr, transport string) []byte {
	now := s.cfg.Now()
	var q dns.Msg
	if err := q.Unpack(raw); err != nil || q.Response {
		return nil
	}
	resp := new(dns.Msg)
	resp.SetReply(&q)
	resp.Authoritative = true
	resp.RecursionAvailable = false

	nonce := ""
	switch {
	case q.Opcode != dns.OpcodeQuery:
		resp.SetRcode(&q, dns.RcodeNotImplemented)
		resp.Authoritative = false
	case len(q.Question) != 1:
		resp.SetRcode(&q, dns.RcodeFormatError)
		resp.Authoritative = false
	default:
		nonce = s.answer(&q, resp)
	}
	s.addEDNS(&q, resp)

	maxSize := dns.MinMsgSize
	if opt := q.IsEdns0(); opt != nil {
		maxSize = int(min(max(opt.UDPSize(), dns.MinMsgSize), 1232))
	}
	if transport == "tcp" {
		maxSize = dns.MaxMsgSize
	}
	resp.Truncate(maxSize)
	out, err := resp.Pack()
	if err != nil {
		s.log.Error("dnsauth: pack response", "err", err)
		return nil
	}
	if nonce != "" {
		s.record(nonce, now, "", newQuery(s.cfg.Instance, transport, src, dst, &q, raw, resp.Rcode))
	}
	return out
}

// answer fills resp for the single question and returns the page nonce when the name is a
// resolver probe that should be recorded.
func (s *Server) answer(q, resp *dns.Msg) string {
	question := q.Question[0]
	name := strings.ToLower(question.Name)
	if question.Qclass != dns.ClassINET || !dns.IsSubDomain(s.zone, name) {
		resp.SetRcode(q, dns.RcodeRefused)
		resp.Authoritative = false
		return ""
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
	case dns.IsSubDomain(name, s.probe):
		// The probe label (and anything between it and the zone) is an empty non-terminal: it
		// must answer NODATA, not NXDOMAIN, or a resolver that minimises query names (RFC 9156)
		// would stop before it reaches the probe name (RFC 8020).
	default:
		nonce, ok := s.probeNonce(name)
		if !ok {
			resp.SetRcode(q, dns.RcodeNameError)
			resp.Ns = append(resp.Ns, s.soa)
			return ""
		}
		var addrs []netip.Addr
		addrs = append(addrs, s.cfg.A...)
		addrs = append(addrs, s.cfg.AAAA...)
		resp.Answer = addressRRs(question, addrs, ttl)
		if len(resp.Answer) == 0 {
			resp.Ns = append(resp.Ns, s.soa)
		}
		return nonce
	}
	if len(resp.Answer) == 0 {
		resp.Ns = append(resp.Ns, s.soa)
	}
	return ""
}

// probeNonce extracts the page nonce from [<label>.]<nonce label>.<probe label>.<zone> and
// returns it when the store knows it. Unknown nonces are not recorded, so random names cost one
// lookup and nothing else.
func (s *Server) probeNonce(name string) (string, bool) {
	rest, ok := strings.CutSuffix(name, "."+s.probe)
	if !ok || rest == "" {
		return "", false
	}
	labels := strings.Split(rest, ".")
	nonce, ok := probe.NonceFromLabel(labels[len(labels)-1])
	if !ok {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, known, err := s.rec.NonceSession(ctx, nonce)
	if err != nil {
		s.log.Error("dnsauth: resolve nonce", "err", err)
		return "", false
	}
	return nonce, known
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

// addEDNS answers EDNS queries with EDNS, echoing ECS with scope 0: the answers do not depend on
// the client subnet, so resolvers may cache them for everyone (RFC 7871, section 7.2.1).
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
		}
	}
	resp.Extra = append(resp.Extra, out)
}

func (s *Server) record(nonce string, at time.Time, connID string, data any) {
	obs, err := probe.Observe(probe.KindDNS, probe.SignalDNS, at, connID, nonce, data)
	if err == nil {
		err = s.rec.ObserveNonce(context.Background(), nonce, obs)
	}
	if err != nil {
		s.log.Error("dnsauth: record observation", "instance", s.cfg.Instance, "err", err)
	}
}

// Query is one resolver query for a probe name: the data of a "dns" observation with type
// "query". The observation's time is when the query arrived.
type Query struct {
	Type      string `json:"type"`
	Instance  string `json:"instance"`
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
	FlagBits uint16       `json:"flagBits"`
	Options  []EDNSOption `json:"options"`
}

// EDNSOption is one EDNS option in wire order; Data is its raw value in hex.
type EDNSOption struct {
	Code uint16 `json:"code"`
	Data string `json:"data"`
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

func newQuery(instance, transport string, src, dst net.Addr, q *dns.Msg, raw []byte, rcode int) Query {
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
		for i, o := range opt.Option {
			eo := EDNSOption{Code: o.Option()}
			if i < len(data) {
				eo.Data = hex.EncodeToString(data[i])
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
