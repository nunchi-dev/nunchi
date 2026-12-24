package main

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/cssprobe"
	"github.com/nunchi-dev/nunchi/server/internal/dnsauth"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/quiccap"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/stun"
	"github.com/nunchi-dev/nunchi/server/internal/telemetry"
)

// probeSecretEnv names the environment variable that may hold the probe secret.
const probeSecretEnv = "NUNCHI_PROBE_SECRET"

const (
	// instanceName labels what the probes of this process record.
	instanceName = "server"
	// altSvcMaxAge is how long a browser remembers that the server speaks HTTP/3: about a visit.
	// A later one needs a connection over TCP first (ingest, http3.go).
	altSvcMaxAge = 10 * time.Minute
	// maxICEAddrs is how many URLs an entry of a plan's iceServers may have.
	maxICEAddrs = 8
)

// probeFlags are the flags of the probe modules. Each module is off until its flags turn it on.
type probeFlags struct {
	secretFile                          string
	stunListen, stunPublic              string
	dnsListen, dnsZone, dnsA, dnsStatic string
	dnsCNAME                            map[string]string
	dnsFetchPort                        int
	cssCatalog                          string
	h3Listen                            string
	h3PublicPort                        int
}

func (f *probeFlags) register(fs *flag.FlagSet) {
	fs.StringVar(&f.secretFile, "probe-secret-file", "", "file holding the secret that signs the probes' credentials and URLs (at least 32 characters); "+probeSecretEnv+" may hold it instead. Without either, the server draws one at start, which serves one process")
	fs.StringVar(&f.stunListen, "stun-listen", "", "comma-separated UDP addresses of the STUN/TURN probe, e.g. 203.0.113.1:3478,203.0.113.1:3479,203.0.113.2:3478; empty disables. Two IP addresses tell the NAT's mapping behaviour, a second port on one of them its kind")
	fs.StringVar(&f.stunPublic, "stun-public", "", "comma-separated IP addresses and ports that browsers reach each of -stun-listen at, in the same order; needed when one listens on every address or is behind a NAT")
	fs.StringVar(&f.dnsListen, "dns-listen", "", "UDP and TCP address of the authoritative DNS server of the resolver probe, e.g. :53; empty disables")
	fs.StringVar(&f.dnsZone, "dns-zone", "", "zone that is delegated to -dns-listen, e.g. probe.example.com. The TLS certificate must cover *.r.<zone>")
	fs.StringVar(&f.dnsA, "dns-a", "", "comma-separated IP addresses that browsers reach this server at, which the probe names resolve to")
	fs.Func("dns-cname", "`NAME=TARGET`: a name of the zone that stands for one outside it (repeatable), such as _acme-challenge.r=challenge.example.org for the DNS challenge of the probe hosts' certificate", func(v string) error {
		if v == "" {
			return nil // a Compose file can leave out no flag
		}
		name, target, _ := strings.Cut(v, "=")
		if name == "" || target == "" {
			return fmt.Errorf("%q is no name=target", v)
		}
		if f.dnsCNAME == nil {
			f.dnsCNAME = map[string]string{}
		}
		if f.dnsCNAME[name] != "" {
			return fmt.Errorf("%q is there twice", name)
		}
		f.dnsCNAME[name] = target
		return nil
	})
	fs.StringVar(&f.dnsStatic, "dns-static", "", "comma-separated name=address records of the zone besides the probe names (@ is the zone itself); @ and ns1 are -dns-a unless given")
	fs.IntVar(&f.dnsFetchPort, "dns-fetch-port", 0, "port that browsers reach the TLS listener at, for the URL of the resolver probe (default: the port of -listen)")
	fs.StringVar(&f.cssCatalog, "css-catalog", "", "comma-separated catalogs of the CSS-only probes (packages/css-probes/generated); empty disables. The newest version goes into plans")
	fs.StringVar(&f.h3Listen, "h3-listen", "", "UDP address of HTTP/3 with QUIC Initial capture, e.g. :443; empty disables. Answers to a session that has a connection over TCP then offer it (Alt-Svc)")
	fs.IntVar(&f.h3PublicPort, "h3-public-port", 0, "UDP port that browsers reach -h3-listen at (default: its own)")
}

// listenAddrs returns the addresses that the probes listen on.
func (f *probeFlags) listenAddrs() []string {
	return append(splitList(f.stunListen), f.dnsListen, f.h3Listen)
}

// probeSettings are the probe flags, checked. Nothing is bound yet.
type probeSettings struct {
	flags       probeFlags
	secret      []byte
	stunPublic  []netip.AddrPort
	dnsA        []netip.Addr
	dnsAAAA     []netip.Addr
	dnsStatic   map[string][]netip.Addr
	cssCatalogs []*cssprobe.Catalog
}

// settings checks the flags, so that a combination that cannot work stops the server at start.
func (f probeFlags) settings() (*probeSettings, error) {
	s := &probeSettings{flags: f, dnsStatic: map[string][]netip.Addr{}}
	var err error
	if s.secret, err = probeSecret(f.secretFile); err != nil {
		return nil, err
	}
	if err := s.parseSTUN(); err != nil {
		return nil, err
	}
	if err := s.parseDNS(); err != nil {
		return nil, err
	}
	for _, file := range splitList(f.cssCatalog) {
		data, err := os.ReadFile(file)
		if err != nil {
			return nil, fmt.Errorf("-css-catalog: %w", err)
		}
		c, err := cssprobe.ParseCatalog(data)
		if err != nil {
			return nil, fmt.Errorf("-css-catalog %s: %w", file, err)
		}
		s.cssCatalogs = append(s.cssCatalogs, c)
	}
	if f.h3PublicPort != 0 && f.h3Listen == "" {
		return nil, errors.New("-h3-public-port needs -h3-listen")
	}
	for name, port := range map[string]int{"-h3-public-port": f.h3PublicPort, "-dns-fetch-port": f.dnsFetchPort} {
		if port < 0 || port > 65535 {
			return nil, fmt.Errorf("%s %d is no port", name, port)
		}
	}
	return s, nil
}

// probeSecret reads the probe secret, or draws one. A secret that is drawn ends with the process,
// and so do the credentials and URLs that it signed: a page has them for ten minutes at most.
func probeSecret(file string) ([]byte, error) {
	var secret string
	switch env := os.Getenv(probeSecretEnv); {
	case file != "" && env != "":
		return nil, fmt.Errorf("give the probe secret in -probe-secret-file or %s, not both", probeSecretEnv)
	case file != "":
		data, err := os.ReadFile(file)
		if err != nil {
			return nil, fmt.Errorf("-probe-secret-file: %w", err)
		}
		secret = strings.TrimSpace(string(data))
	case env != "":
		secret = strings.TrimSpace(env)
	default:
		drawn := make([]byte, 32)
		_, _ = rand.Read(drawn) // never fails (crypto/rand)
		return drawn, nil
	}
	if len(secret) < 32 {
		return nil, errors.New("the probe secret must have at least 32 characters")
	}
	return []byte(secret), nil
}

func (s *probeSettings) parseSTUN() error {
	listen := splitList(s.flags.stunListen)
	if len(listen) == 0 {
		if s.flags.stunPublic != "" {
			return errors.New("-stun-public needs -stun-listen")
		}
		return nil
	}
	if len(listen) > maxICEAddrs {
		return fmt.Errorf("-stun-listen has %d addresses; a page gets at most %d", len(listen), maxICEAddrs)
	}
	for _, a := range splitList(s.flags.stunPublic) {
		ap, err := netip.ParseAddrPort(a)
		if err != nil || ap.Port() == 0 || ap.Addr().IsUnspecified() {
			return fmt.Errorf("-stun-public: %q is no IP address and port that a browser can reach", a)
		}
		if slices.Contains(s.stunPublic, ap) {
			return fmt.Errorf("-stun-public: %s is there twice", a)
		}
		s.stunPublic = append(s.stunPublic, ap)
	}
	if n := len(s.stunPublic); n != 0 && n != len(listen) {
		return fmt.Errorf("-stun-public has %d addresses, -stun-listen %d", n, len(listen))
	}
	return nil
}

func (s *probeSettings) parseDNS() error {
	f := s.flags
	if f.dnsListen == "" && f.dnsZone == "" {
		// -dns-fetch-port says where the TLS listener is, which is so without the probe too: a
		// Compose file, which can leave out no flag, always gives it.
		if f.dnsA != "" || f.dnsStatic != "" || len(f.dnsCNAME) > 0 {
			return errors.New("-dns-a, -dns-static and -dns-cname need -dns-listen and -dns-zone")
		}
		return nil
	}
	if f.dnsListen == "" || f.dnsZone == "" || f.dnsA == "" {
		return errors.New("-dns-listen, -dns-zone and -dns-a go together")
	}
	if err := dnsauth.CheckZone(f.dnsZone); err != nil {
		return fmt.Errorf("-dns-zone: %w", err)
	}
	var all []netip.Addr
	for _, a := range splitList(f.dnsA) {
		ip, err := netip.ParseAddr(a)
		if err != nil || ip.IsUnspecified() {
			return fmt.Errorf("-dns-a: %q is no IP address that a browser can reach", a)
		}
		all = append(all, ip)
		if ip.Unmap().Is4() {
			s.dnsA = append(s.dnsA, ip.Unmap())
		} else {
			s.dnsAAAA = append(s.dnsAAAA, ip)
		}
	}
	for _, record := range splitList(f.dnsStatic) {
		name, addr, _ := strings.Cut(record, "=")
		ip, err := netip.ParseAddr(addr)
		if err != nil || name == "" {
			return fmt.Errorf("-dns-static: %q is no name=address", record)
		}
		s.dnsStatic[name] = append(s.dnsStatic[name], ip)
	}
	for _, name := range []string{"@", "ns1"} {
		if s.dnsStatic[name] == nil {
			s.dnsStatic[name] = all
		}
	}
	return nil
}

// probeHostPattern is the name that the TLS certificate must have for the resolver probe, or ""
// without one.
func (f *probeFlags) probeHostPattern() string {
	if f.dnsZone == "" {
		return ""
	}
	return "*." + dnsauth.DefaultProbeLabel + "." + strings.TrimSuffix(f.dnsZone, ".")
}

// checkProbeCertificate reports whether the certificate covers the host of a resolver probe. With
// one that does not, no page could load the probe's URL, and the reports would lack the resolver.
func checkProbeCertificate(cert tls.Certificate, pattern string) error {
	if pattern == "" {
		return nil
	}
	leaf := cert.Leaf
	if leaf == nil {
		var err error
		if leaf, err = x509.ParseCertificate(cert.Certificate[0]); err != nil {
			return err
		}
	}
	if err := leaf.VerifyHostname(strings.Replace(pattern, "*", "n-0", 1)); err != nil {
		return fmt.Errorf("the resolver probe needs a certificate for %s: %w", pattern, err)
	}
	return nil
}

// probes are the probe modules of the server, with the sockets that were bound for them.
type probes struct {
	log *slog.Logger
	// params are what plans say of the probes.
	params ingest.Probes

	stun      *stun.Server
	stunConns []net.PacketConn

	dns    *dnsauth.Server
	dnsUDP net.PacketConn
	dnsTCP net.Listener
	fetch  http.Handler // of the probe hosts

	css *cssprobe.Handler

	h3     *quiccap.Server
	h3Conn net.PacketConn
	altSvc string // the value of Alt-Svc
}

// openProbes binds the sockets of the probes that the settings turn on and constructs them over
// rec. tlsPort is the port of the TLS listener. On an error it closes what it bound.
func openProbes(s *probeSettings, rec store.Recorder, tlsPort int, log *slog.Logger) (p *probes, err error) {
	p = &probes{log: log}
	defer func() {
		if err != nil {
			p.close()
			p = nil
		}
	}()
	if err := p.openSTUN(s, rec); err != nil {
		return p, err
	}
	if err := p.openDNS(s, rec, tlsPort); err != nil {
		return p, err
	}
	if len(s.cssCatalogs) > 0 {
		if p.css, err = cssprobe.New(cssprobe.Config{Instance: instanceName, Catalogs: s.cssCatalogs, Key: probe.ChannelKey(s.secret),
			MaxNonces: maxProbeNonces, MaxSessions: maxProbeSessions, Logger: log}, rec); err != nil {
			return p, fmt.Errorf("-css-catalog: %w", err)
		}
		version := 0
		for _, c := range s.cssCatalogs {
			version = max(version, c.Version)
		}
		p.params.Stylesheet = func(nonce string) string { return p.css.PlanStylesheetPath(nonce, version) }
		p.params.CSSCatalogs = s.cssCatalogs // bundles decode the loads into cssBits
		p.params.Instance = instanceName
	}
	if s.flags.h3Listen != "" {
		if p.h3Conn, err = net.ListenPacket("udp", s.flags.h3Listen); err != nil {
			return p, fmt.Errorf("-h3-listen: %w", err)
		}
		port := s.flags.h3PublicPort
		if port == 0 {
			port = p.h3Conn.LocalAddr().(*net.UDPAddr).Port
		}
		p.altSvc = `h3=":` + strconv.Itoa(port) + `"; ma=` + strconv.Itoa(int(altSvcMaxAge.Seconds()))
	}
	return p, nil
}

// Each module remembers what so many nonces and sessions have added, about 200 bytes each.
const (
	maxProbeNonces   = 1 << 16
	maxProbeSessions = 1 << 15
)

func (p *probes) openSTUN(s *probeSettings, rec store.Recorder) error {
	public := slices.Clone(s.stunPublic)
	for _, addr := range splitList(s.flags.stunListen) {
		pc, err := net.ListenPacket("udp", addr)
		if err != nil {
			return fmt.Errorf("-stun-listen: %w", err)
		}
		p.stunConns = append(p.stunConns, pc)
		if len(s.stunPublic) == 0 {
			local := pc.LocalAddr().(*net.UDPAddr).AddrPort()
			if local.Addr().IsUnspecified() {
				return fmt.Errorf("-stun-listen %s is every address of this host: say in -stun-public where browsers reach it", addr)
			}
			public = append(public, netip.AddrPortFrom(local.Addr().Unmap(), local.Port()))
		}
	}
	if len(p.stunConns) == 0 {
		return nil
	}
	var err error
	if p.stun, err = stun.New(stun.Config{Instance: instanceName, Secret: s.secret, Public: public,
		MaxNonces: maxProbeNonces, MaxSessions: maxProbeSessions, Logger: p.log}, rec); err != nil {
		return err
	}
	addrs := make([]string, len(public))
	hosts := map[netip.Addr]bool{}
	for i, ap := range public {
		addrs[i] = ap.String()
		hosts[ap.Addr()] = true
	}
	if len(hosts) < 2 {
		p.log.Warn("the STUN probe has one IP address: it cannot tell how a visitor's NAT maps addresses", "address", addrs)
	}
	p.params.ICEServers = func(nonce string, expires time.Time) ([]contract.ICEServer, error) {
		user, credential, err := stun.Credentials(s.secret, nonce, expires)
		if err != nil {
			return nil, err
		}
		return stun.ICEServers(addrs, user, credential), nil
	}
	return nil
}

func (p *probes) openDNS(s *probeSettings, rec store.Recorder, tlsPort int) error {
	f := s.flags
	if f.dnsListen == "" {
		return nil
	}
	port := f.dnsFetchPort
	if port == 0 {
		port = tlsPort
	}
	var err error
	if p.dns, err = dnsauth.New(dnsauth.Config{Instance: instanceName, Zone: f.dnsZone, A: s.dnsA, AAAA: s.dnsAAAA, Static: s.dnsStatic, CNAME: f.dnsCNAME,
		Key: probe.ChannelKey(s.secret), FetchPort: port, MaxNonces: maxProbeNonces, MaxSessions: maxProbeSessions, Logger: p.log}, rec); err != nil {
		return fmt.Errorf("-dns-zone: %w", err)
	}
	if p.dnsUDP, p.dnsTCP, err = dnsauth.Listen(f.dnsListen); err != nil {
		return fmt.Errorf("-dns-listen: %w", err)
	}
	p.params.ResolverURL = p.dns.ProbeURL
	return nil
}

// register adds the routes of the probes to the API's mux, and returns the handler of everything
// that the public listeners serve.
func (p *probes) register(mux *http.ServeMux, svc *ingest.Service) http.Handler {
	if p.css != nil {
		// With its method: the API has "OPTIONS /", and neither pattern would be the narrower one.
		mux.Handle("GET "+cssprobe.DefaultPrefix, svc.CountedProbe(p.css))
	}
	if p.dns != nil {
		routes := http.NewServeMux()
		p.dns.RegisterRoutes(routes)
		p.fetch = svc.CountedProbe(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// A page loads one URL of its probe host. A connection that was made for it is good
			// for nothing else, and would count among those of its network until it is idle.
			if r.TLS != nil && p.dns.IsProbeHost(r.TLS.ServerName) {
				w.Header().Set("Connection", "close")
			}
			routes.ServeHTTP(w, r)
		}))
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if p.dns != nil {
			if p.dns.IsProbeHost(hostOnly(r.Host)) {
				p.fetch.ServeHTTP(w, r)
				return
			}
			// Nothing of a connection to a probe host is recorded (unrecorded), so it is no use to
			// a session. A browser may send the requests of another host on it, since the certificate
			// covers both (RFC 9113, section 9.1.1), and sends them again on another connection.
			if r.TLS != nil && p.dns.IsProbeHost(r.TLS.ServerName) {
				http.Error(w, "this connection is for the resolver probe", http.StatusMisdirectedRequest)
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

// unrecorded reports whether nothing of a connection with a server name is recorded. That of a
// connection to a probe host names a page nonce, so it belongs to a visit, which it is never bound
// to: nothing would delete its record with the visit, or put it into a bundle.
func (p *probes) unrecorded(serverName string) bool {
	return p.dns != nil && p.dns.IsProbeHost(serverName)
}

func hostOnly(hostport string) string {
	if host, _, err := net.SplitHostPort(hostport); err == nil {
		return host
	}
	return hostport
}

// openHTTP3 constructs the HTTP/3 server, which serves handler as fs does over TCP: what its
// connections may take counts with those over TCP, and they are recorded and bound alike.
// counts, when not nil, counts its connections.
func (p *probes) openHTTP3(rec store.Recorder, tlsCfg *tls.Config, handler http.Handler, svc *ingest.Service, fs *front.Server, counts *telemetry.Front) error {
	if p.h3Conn == nil {
		return nil
	}
	cfg := quiccap.Config{
		Instance: instanceName, RequireRetry: true, MaxFlows: maxFlows, MaxPinned: maxFlows / 4, Logger: p.log,
		Admit: svc.AdmitConn, OnClose: svc.ForgetConn, Unrecorded: p.unrecorded,
		AdmitCapture: func(ctx context.Context, connID, remote string, n int) bool {
			return svc.AdmitCapture(ctx, connID, remote, flightWeight*n)
		},
		OnOpen: func(ctx context.Context, connID, remote string) {
			svc.TrackConn(connID)
			fs.RecordIPIntel(ctx, connID, remote)
		},
	}
	countQUIC(&cfg, counts)
	var err error
	p.h3, err = quiccap.New(cfg, rec, tlsCfg, handler)
	return err
}

const (
	// maxFlows bounds the first flights that wait for quic-go to look at them, about 35 KB each at
	// most: it queues no more than 1,024 datagrams.
	maxFlows = 2048
	// flightWeight is what a byte of a first flight counts among the captures of its network. It
	// is kept with the record of its connection, in the memory of the store, while the captures of
	// a connection over TCP are on disk.
	flightWeight = 8
)

// modules returns what is to run.
func (p *probes) modules() []Module {
	var out []Module
	if p.stun != nil {
		out = append(out, module{"stun", func(ctx context.Context) error { return p.stun.Serve(ctx, p.stunConns...) }})
	}
	if p.dns != nil {
		out = append(out, module{"dns", func(ctx context.Context) error { return p.dns.Serve(ctx, p.dnsUDP, p.dnsTCP) }})
	}
	if p.h3 != nil {
		out = append(out, module{"http/3", func(ctx context.Context) error { return p.h3.Serve(ctx, p.h3Conn) }})
	}
	return out
}

// logStart says what runs.
func (p *probes) logStart() {
	if p.stun != nil {
		addrs := make([]string, len(p.stunConns))
		for i, c := range p.stunConns {
			addrs[i] = c.LocalAddr().String()
		}
		p.log.Info("probe", "module", "stun", "addr", addrs)
	}
	if p.dns != nil {
		p.log.Info("probe", "module", "dns", "addr", p.dnsUDP.LocalAddr().String())
	}
	if p.css != nil {
		p.log.Info("probe", "module", "css", "path", cssprobe.DefaultPrefix)
	}
	if p.h3Conn != nil {
		p.log.Info("probe", "module", "http/3", "addr", p.h3Conn.LocalAddr().String(), "altSvc", p.altSvc)
	}
}

// close closes the sockets, for a server that does not start after all.
func (p *probes) close() {
	for _, c := range p.stunConns {
		_ = c.Close()
	}
	for _, c := range []io.Closer{p.dnsUDP, p.dnsTCP, p.h3Conn} {
		if c != nil {
			_ = c.Close()
		}
	}
}

// splitList splits a comma-separated flag.
func splitList(s string) []string {
	var out []string
	for part := range strings.SplitSeq(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}
