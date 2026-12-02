// Command nunchi-probes runs Nunchi's active network probes on their own for the probe lab in
// deploy/probes: the STUN/TURN service (media.ice), the authoritative DNS server for resolver
// probes (net.dns.resolver), the CSS-only probe endpoints (css.nojs-probes) and an HTTP/3 endpoint
// that captures QUIC Initials (net.http3.quic).
//
// It is lab-only and refuses to start without -lab. Observations go to a probe.DirRecorder in
// -sink-dir (<sink-dir>/sessions/<sid>/network/*.jsonl, connections and their captures under
// <sink-dir>/conns), which has no retention, no deletion and no session join across hosts. In
// production the same modules run inside nunchi-server with the evidence store as store.Recorder;
// the two STUN addresses that NAT mapping needs are two listen addresses of that process. A probe
// on a host of its own needs a Recorder connected to the shared evidence store, which does not
// exist yet.
//
// With an HTTP listener, -lab also serves /lab/, a page that runs every probe for one session,
// and /lab/result, which recomputes the derived values from the recorded files. Instances that
// share one -sink-dir (the second STUN IP in the lab) join observations to the same sessions.
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/cssprobe"
	"github.com/nunchi-dev/nunchi/server/internal/dnsauth"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/quiccap"
	"github.com/nunchi-dev/nunchi/server/internal/stun"
)

// version is overridden at build time with -ldflags "-X main.version=...".
var version = "0.0.0-dev"

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout, nil); err != nil {
		fmt.Fprintln(os.Stderr, "nunchi-probes:", err)
		os.Exit(1)
	}
}

type config struct {
	instance  string
	sinkDir   string
	turnKey   []byte
	stunAddrs []string
	publicIP  netip.Addr

	dnsAddr   string
	dnsZone   string
	dnsA      []netip.Addr
	dnsStatic map[string][]netip.Addr

	httpAddr    string
	cssCatalogs []string

	h3Addr   string
	tlsCert  string
	tlsKey   string
	tlsNames []string

	lab         bool
	labICE      []string
	labHTTPPort string
	labH3Origin string
	labSPKIFile string
}

func parseFlags(args []string, out io.Writer) (*config, error) {
	fs := flag.NewFlagSet("nunchi-probes", flag.ContinueOnError)
	fs.SetOutput(out)
	host, _ := os.Hostname()
	cfg := &config{}
	var (
		turnKey, stunAddrs, publicIP, dnsA, dnsStatic, catalogs, tlsNames, labICE string
		showVersion                                                               bool
	)
	fs.StringVar(&cfg.instance, "instance", host, "instance label recorded with every observation")
	fs.StringVar(&cfg.sinkDir, "sink-dir", "", "directory that receives observations (required)")
	fs.StringVar(&turnKey, "turn-secret", os.Getenv("NUNCHI_TURN_SECRET"), "probe secret: signs TURN REST credentials and the DNS and CSS channel tags (env NUNCHI_TURN_SECRET)")
	fs.StringVar(&stunAddrs, "stun-listen", "", "comma-separated UDP addresses for STUN/TURN, e.g. :3478,:3479")
	fs.StringVar(&publicIP, "public-ip", "", "address clients reach the STUN listeners at, recorded when they bind 0.0.0.0")
	fs.StringVar(&cfg.dnsAddr, "dns-listen", "", "UDP and TCP address of the authoritative DNS server, e.g. :53")
	fs.StringVar(&cfg.dnsZone, "dns-zone", "", "zone the DNS server is authoritative for")
	fs.StringVar(&dnsA, "dns-a", "", "comma-separated addresses that probe names resolve to")
	fs.StringVar(&dnsStatic, "dns-static", "", "comma-separated name=address records relative to the zone (@ for the apex)")
	fs.StringVar(&cfg.httpAddr, "http-listen", "", "HTTP address for the CSS probes, the resolver-probe resource and the lab")
	fs.StringVar(&catalogs, "css-catalog", "", "comma-separated CSS probe catalog files (from @nunchi/css-probes)")
	fs.StringVar(&cfg.h3Addr, "h3-listen", "", "UDP address of the HTTP/3 endpoint that captures QUIC Initials")
	fs.StringVar(&cfg.tlsCert, "tls-cert", "", "certificate for HTTP/3 (PEM); a self-signed one is generated when empty")
	fs.StringVar(&cfg.tlsKey, "tls-key", "", "private key for -tls-cert (PEM)")
	fs.StringVar(&tlsNames, "tls-names", "localhost", "comma-separated names of the generated certificate")
	fs.BoolVar(&cfg.lab, "lab", false, "run as part of the probe lab (required; never in production) and serve /lab/ on the HTTP listener")
	fs.StringVar(&labICE, "lab-ice", "", "comma-separated STUN/TURN addresses (host:port) the lab page gathers against")
	fs.StringVar(&cfg.labHTTPPort, "lab-http-port", "8080", "port of this server as the lab browser reaches it")
	fs.StringVar(&cfg.labH3Origin, "lab-h3-origin", "", "https origin of the HTTP/3 endpoint as the lab browser reaches it")
	fs.StringVar(&cfg.labSPKIFile, "lab-spki-file", "", "write the base64 SHA-256 SPKI hash of the HTTP/3 certificate here")
	fs.BoolVar(&showVersion, "version", false, "print the version and exit")
	if err := fs.Parse(args); err != nil {
		return nil, err
	}
	if showVersion {
		fmt.Fprintf(out, "nunchi-probes %s (registry %s)\n", version, contract.RegistryVersion)
		return nil, nil
	}
	if !cfg.lab {
		return nil, errors.New("-lab is required: this command records into a directory without retention, " +
			"deletion or a shared store, so it only runs the probe lab; production probes run inside nunchi-server")
	}
	if cfg.sinkDir == "" {
		return nil, errors.New("-sink-dir is required")
	}
	var err error
	cfg.turnKey = []byte(turnKey)
	cfg.stunAddrs = split(stunAddrs)
	cfg.cssCatalogs = split(catalogs)
	if (len(cfg.stunAddrs) > 0 || cfg.dnsZone != "" || len(cfg.cssCatalogs) > 0) && len(cfg.turnKey) < 16 {
		return nil, errors.New("-turn-secret of at least 16 bytes is required with -stun-listen, -dns-zone or -css-catalog")
	}
	if publicIP != "" {
		if cfg.publicIP, err = netip.ParseAddr(publicIP); err != nil {
			return nil, fmt.Errorf("-public-ip: %w", err)
		}
	}
	if cfg.dnsA, err = parseAddrs(dnsA); err != nil {
		return nil, fmt.Errorf("-dns-a: %w", err)
	}
	cfg.dnsStatic = map[string][]netip.Addr{}
	for _, kv := range split(dnsStatic) {
		name, addr, ok := strings.Cut(kv, "=")
		a, err := netip.ParseAddr(addr)
		if !ok || err != nil {
			return nil, fmt.Errorf("-dns-static: bad record %q", kv)
		}
		cfg.dnsStatic[name] = append(cfg.dnsStatic[name], a)
	}
	if cfg.dnsAddr != "" && cfg.dnsZone == "" {
		return nil, errors.New("-dns-zone is required with -dns-listen")
	}
	cfg.tlsNames = split(tlsNames)
	cfg.labICE = split(labICE)
	return cfg, nil
}

func split(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

func parseAddrs(s string) ([]netip.Addr, error) {
	var out []netip.Addr
	for _, p := range split(s) {
		a, err := netip.ParseAddr(p)
		if err != nil {
			return nil, err
		}
		out = append(out, a)
	}
	return out, nil
}

// probes is the running set of probe modules and the sockets this command bound for them.
type probes struct {
	cfg *config
	log *slog.Logger
	rec *probe.DirRecorder

	stun *stun.Server
	dns  *dnsauth.Server
	css  *cssprobe.Handler
	h3   *quiccap.Server
	lab  *lab

	stunConns []net.PacketConn
	stunAddrs []net.Addr
	dnsUDP    net.PacketConn
	dnsTCP    net.Listener
	httpLn    net.Listener
	h3Conn    net.PacketConn

	httpHandler http.Handler
}

// run starts the configured probes and blocks until ctx is done. ready, when not nil, receives
// the running probes once every listener is bound (for tests).
func run(ctx context.Context, args []string, out io.Writer, ready chan<- *probes) error {
	cfg, err := parseFlags(args, out)
	if err != nil || cfg == nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	log := slog.New(slog.NewJSONHandler(out, nil)).With("instance", cfg.instance)
	p, err := start(cfg, log)
	if err != nil {
		return err
	}
	log.Info("probes running", "version", version, "stun", cfg.stunAddrs, "dns", cfg.dnsAddr, "http", cfg.httpAddr, "h3", cfg.h3Addr)
	if ready != nil {
		ready <- p
	}
	return p.serve(ctx)
}

// start builds the modules and binds their sockets. On error it closes whatever it bound and
// returns the error; it never returns a partly started set.
func start(cfg *config, log *slog.Logger) (*probes, error) {
	p := &probes{cfg: cfg, log: log, rec: &probe.DirRecorder{Root: cfg.sinkDir}}
	if err := p.open(); err != nil {
		p.closeSockets()
		return nil, err
	}
	return p, nil
}

func (p *probes) open() (err error) {
	cfg, log := p.cfg, p.log
	if err := os.MkdirAll(cfg.sinkDir, 0o750); err != nil {
		return err
	}
	mux := http.NewServeMux()

	if len(cfg.stunAddrs) > 0 {
		if p.stun, err = stun.New(stun.Config{Instance: cfg.instance, PublicIP: cfg.publicIP, Secret: cfg.turnKey, Logger: log}, p.rec); err != nil {
			return err
		}
		for _, a := range cfg.stunAddrs {
			pc, err := net.ListenPacket("udp", a)
			if err != nil {
				return fmt.Errorf("stun listen %s: %w", a, err)
			}
			p.stunConns = append(p.stunConns, pc)
			p.stunAddrs = append(p.stunAddrs, pc.LocalAddr())
		}
	}

	if cfg.dnsZone != "" {
		p.dns, err = dnsauth.New(dnsauth.Config{Instance: cfg.instance, Zone: cfg.dnsZone, A: cfg.dnsA, Static: cfg.dnsStatic, Key: probe.ChannelKey(cfg.turnKey), Logger: log}, p.rec)
		if err != nil {
			return err
		}
		p.dns.RegisterRoutes(mux)
	}
	if cfg.dnsAddr != "" {
		if p.dnsUDP, p.dnsTCP, err = listenDNS(cfg.dnsAddr); err != nil {
			return fmt.Errorf("dns listen: %w", err)
		}
	}

	if len(cfg.cssCatalogs) > 0 {
		var catalogs []*cssprobe.Catalog
		for _, path := range cfg.cssCatalogs {
			c, err := readCatalog(path)
			if err != nil {
				return err
			}
			catalogs = append(catalogs, c)
		}
		if p.css, err = cssprobe.New(cssprobe.Config{Instance: cfg.instance, Catalogs: catalogs, Key: probe.ChannelKey(cfg.turnKey), Logger: log}, p.rec); err != nil {
			return err
		}
		p.css.RegisterRoutes(mux)
	}

	if cfg.lab {
		p.lab = newLab(p)
		mux.Handle("/lab/", p.lab)
	}

	if cfg.h3Addr != "" {
		cert, err := loadOrGenerateCert(cfg)
		if err != nil {
			return err
		}
		if p.h3, err = quiccap.New(quiccap.Config{Instance: cfg.instance, Logger: log}, p.rec, &tls.Config{Certificates: []tls.Certificate{cert}}, mux); err != nil {
			return err
		}
		if p.h3Conn, err = net.ListenPacket("udp", cfg.h3Addr); err != nil {
			return fmt.Errorf("h3 listen: %w", err)
		}
	}
	if cfg.httpAddr != "" {
		if p.httpLn, err = net.Listen("tcp", cfg.httpAddr); err != nil {
			return fmt.Errorf("http listen: %w", err)
		}
	}
	p.httpHandler = mux
	return nil
}

// listenDNS binds UDP and TCP on the same port, as DNS needs. With port 0 the system picks a UDP
// port that may already be taken for TCP; then it tries another one.
func listenDNS(addr string) (net.PacketConn, net.Listener, error) {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, nil, err
	}
	for attempt := 1; ; attempt++ {
		pc, err := net.ListenPacket("udp", addr)
		if err != nil {
			return nil, nil, err
		}
		ln, err := net.Listen("tcp", pc.LocalAddr().String())
		if err == nil {
			return pc, ln, nil
		}
		_ = pc.Close()
		if port != "0" || attempt == 10 {
			return nil, nil, err
		}
	}
}

func readCatalog(path string) (*cssprobe.Catalog, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	c, err := cssprobe.ParseCatalog(b)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	return c, nil
}

// serve runs every module on its sockets until ctx is done or one of them fails.
func (p *probes) serve(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	errs := make(chan error, 8)
	var wg sync.WaitGroup
	goServe := func(name string, f func(context.Context) error) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := f(ctx); err != nil {
				errs <- fmt.Errorf("%s: %w", name, err)
				cancel()
			}
		}()
	}
	if p.stun != nil {
		goServe("stun", func(ctx context.Context) error { return p.stun.Serve(ctx, p.stunConns...) })
	}
	if p.dnsUDP != nil {
		goServe("dnsauth", func(ctx context.Context) error { return p.dns.Serve(ctx, p.dnsUDP, p.dnsTCP) })
	}
	if p.h3 != nil {
		goServe("quiccap", func(ctx context.Context) error { return p.h3.Serve(ctx, p.h3Conn) })
	}
	if p.httpLn != nil {
		srv := &http.Server{Handler: p.httpHandler, ReadHeaderTimeout: 10 * time.Second}
		goServe("http", func(ctx context.Context) error {
			stop := context.AfterFunc(ctx, func() { _ = srv.Close() })
			defer stop()
			if err := srv.Serve(p.httpLn); !errors.Is(err, http.ErrServerClosed) {
				return err
			}
			return nil
		})
	}
	wg.Wait()
	close(errs)
	var all []error
	for err := range errs {
		all = append(all, err)
	}
	return errors.Join(all...)
}

func (p *probes) closeSockets() {
	for _, c := range p.stunConns {
		_ = c.Close()
	}
	for _, c := range []io.Closer{p.dnsUDP, p.dnsTCP, p.httpLn, p.h3Conn} {
		if c != nil {
			_ = c.Close()
		}
	}
}
