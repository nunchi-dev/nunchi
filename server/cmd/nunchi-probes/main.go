// Command nunchi-probes runs Nunchi's active network probes on their own: the STUN/TURN service
// (media.ice), the authoritative DNS server for resolver probes (net.dns.resolver), the CSS-only
// probe endpoints (css.nojs-probes) and an HTTP/3 endpoint that captures QUIC Initials
// (net.http3.quic). It serves deployments that put the probes on separate hosts (a second STUN
// IP, the DNS name server) and the lab in deploy/probes. The front server (nunchi-server) embeds
// the same packages.
//
// Observations are appended to -sink-dir in the evidence-bundle layout,
// <sink-dir>/<probe token>/network/*.jsonl. With -lab the HTTP listener also serves /lab/, a page
// that runs every probe for one session, and /lab/result, which recomputes the derived verdicts
// from the recorded files.
package main

import (
	"context"
	"crypto/tls"
	"encoding/hex"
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

	"github.com/quic-go/quic-go/http3"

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
	tokenKey  []byte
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
		tokenKey, turnKey, stunAddrs, publicIP, dnsA, dnsStatic, catalogs, tlsNames, labICE string
		showVersion                                                                         bool
	)
	fs.StringVar(&cfg.instance, "instance", host, "instance label recorded with every observation")
	fs.StringVar(&cfg.sinkDir, "sink-dir", "", "directory that receives observations (required)")
	fs.StringVar(&tokenKey, "token-key", os.Getenv("NUNCHI_PROBE_TOKEN_KEY"), "probe token key, hex, at least 32 bytes (env NUNCHI_PROBE_TOKEN_KEY)")
	fs.StringVar(&turnKey, "turn-secret", os.Getenv("NUNCHI_TURN_SECRET"), "TURN REST shared secret (env NUNCHI_TURN_SECRET)")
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
	fs.BoolVar(&cfg.lab, "lab", false, "serve the lab pages under /lab/ (never in production)")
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
	if cfg.sinkDir == "" {
		return nil, errors.New("-sink-dir is required")
	}
	var err error
	if cfg.tokenKey, err = hex.DecodeString(tokenKey); err != nil || len(cfg.tokenKey) < probe.MinKeyLen {
		return nil, errors.New("-token-key must be at least 32 bytes of hex")
	}
	cfg.turnKey = []byte(turnKey)
	cfg.stunAddrs = split(stunAddrs)
	if len(cfg.stunAddrs) > 0 && len(cfg.turnKey) < 16 {
		return nil, errors.New("-turn-secret of at least 16 bytes is required with -stun-listen")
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
	cfg.cssCatalogs = split(catalogs)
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

// probes is the running set of probe servers.
type probes struct {
	cfg     *config
	log     *slog.Logger
	keyring *probe.Keyring
	sink    probe.Sink

	stun    *stun.Server
	dns     *dnsauth.Server
	css     *cssprobe.Handler
	quic    *quiccap.Capturer
	h3      *http3.Server
	httpSrv *http.Server
	lab     *lab

	stunAddrs []net.Addr
	dnsUDP    net.PacketConn
	dnsTCP    net.Listener
	httpLn    net.Listener
	h3Conn    net.PacketConn

	closeOnce sync.Once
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
	defer p.close()
	log.Info("probes running", "version", version, "stun", cfg.stunAddrs, "dns", cfg.dnsAddr, "http", cfg.httpAddr, "h3", cfg.h3Addr)
	if ready != nil {
		ready <- p
	}

	errs := make(chan error, 4)
	var wg sync.WaitGroup
	serve := func(f func() error) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := f(); err != nil && !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
				errs <- err
			}
		}()
	}
	if p.dnsUDP != nil {
		serve(func() error { return p.dns.ServeUDP(p.dnsUDP) })
		serve(func() error { return p.dns.ServeTCP(p.dnsTCP) })
	}
	if p.httpLn != nil {
		serve(func() error { return p.httpSrv.Serve(p.httpLn) })
	}
	if p.h3Conn != nil {
		serve(func() error { return p.h3.Serve(p.quic.Wrap(p.h3Conn)) })
	}
	select {
	case <-ctx.Done():
	case err = <-errs:
	}
	p.close()
	wg.Wait()
	return err
}

func start(cfg *config, log *slog.Logger) (p *probes, err error) {
	p = &probes{cfg: cfg, log: log}
	defer func() {
		if err != nil {
			p.close()
		}
	}()
	if p.keyring, err = probe.NewKeyring(cfg.tokenKey); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(cfg.sinkDir, 0o750); err != nil {
		return nil, err
	}
	p.sink = &probe.DirSink{Root: cfg.sinkDir}

	if len(cfg.stunAddrs) > 0 {
		var conns []net.PacketConn
		for _, a := range cfg.stunAddrs {
			pc, err := net.ListenPacket("udp", a)
			if err != nil {
				for _, c := range conns {
					_ = c.Close()
				}
				return nil, fmt.Errorf("stun listen %s: %w", a, err)
			}
			conns = append(conns, pc)
			p.stunAddrs = append(p.stunAddrs, pc.LocalAddr())
		}
		p.stun, err = stun.NewServer(stun.Config{
			Instance: cfg.instance,
			PublicIP: cfg.publicIP,
			Secret:   cfg.turnKey,
			Sink:     p.sink,
			Logger:   log,
		}, conns...)
		if err != nil {
			return nil, err
		}
	}

	if cfg.dnsAddr != "" || cfg.dnsZone != "" {
		p.dns, err = dnsauth.NewServer(dnsauth.Config{
			Instance: cfg.instance,
			Zone:     cfg.dnsZone,
			A:        cfg.dnsA,
			Static:   cfg.dnsStatic,
			Keyring:  p.keyring,
			Sink:     p.sink,
			Logger:   log,
		})
		if err != nil {
			return nil, err
		}
	}
	if cfg.dnsAddr != "" {
		if p.dnsUDP, err = net.ListenPacket("udp", cfg.dnsAddr); err != nil {
			return nil, fmt.Errorf("dns listen: %w", err)
		}
		if p.dnsTCP, err = net.Listen("tcp", p.dnsUDP.LocalAddr().String()); err != nil {
			return nil, fmt.Errorf("dns listen: %w", err)
		}
	}

	if len(cfg.cssCatalogs) > 0 {
		var catalogs []*cssprobe.Catalog
		for _, path := range cfg.cssCatalogs {
			b, err := os.ReadFile(path)
			if err != nil {
				return nil, err
			}
			c, err := cssprobe.ParseCatalog(b)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", path, err)
			}
			catalogs = append(catalogs, c)
		}
		p.css, err = cssprobe.NewHandler(cssprobe.Config{
			Instance: cfg.instance, Catalogs: catalogs, Keyring: p.keyring, Sink: p.sink, Logger: log,
		})
		if err != nil {
			return nil, err
		}
	}

	if cfg.h3Addr != "" {
		cert, err := loadOrGenerateCert(cfg)
		if err != nil {
			return nil, err
		}
		if p.quic, err = quiccap.New(quiccap.Config{Instance: cfg.instance, Sink: p.sink, Logger: log}); err != nil {
			return nil, err
		}
		if p.h3Conn, err = net.ListenPacket("udp", cfg.h3Addr); err != nil {
			return nil, fmt.Errorf("h3 listen: %w", err)
		}
		p.h3 = &http3.Server{
			TLSConfig:   http3.ConfigureTLSConfig(&tls.Config{Certificates: []tls.Certificate{cert}}),
			ConnContext: p.quic.ConnContext,
		}
	}

	if cfg.lab {
		p.lab = newLab(p)
	}
	mux := p.mux()
	if p.h3 != nil {
		p.h3.Handler = p.quic.Middleware(p.tokenOf, mux)
	}
	if cfg.httpAddr != "" {
		if p.httpLn, err = net.Listen("tcp", cfg.httpAddr); err != nil {
			return nil, fmt.Errorf("http listen: %w", err)
		}
		p.httpSrv = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	}
	return p, nil
}

// mux routes resolver-probe hosts to the DNS fetch handler and paths to the CSS probes and lab.
func (p *probes) mux() http.Handler {
	paths := http.NewServeMux()
	if p.css != nil {
		paths.Handle(cssprobe.DefaultPrefix, p.css)
	}
	if p.lab != nil {
		paths.Handle("/lab/", p.lab)
	}
	var fetch http.Handler
	suffix := ""
	if p.dns != nil {
		fetch = p.dns.FetchHandler()
		suffix = "." + dnsauth.DefaultProbeLabel + "." + strings.ToLower(strings.TrimSuffix(p.cfg.dnsZone, "."))
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host := r.Host
		if h, _, err := net.SplitHostPort(host); err == nil {
			host = h
		}
		if fetch != nil && strings.HasSuffix(strings.ToLower(strings.TrimSuffix(host, ".")), suffix) {
			fetch.ServeHTTP(w, r)
			return
		}
		paths.ServeHTTP(w, r)
	})
}

// tokenOf names the session of an HTTP/3 request: the lab passes the probe token as ?t=.
func (p *probes) tokenOf(r *http.Request) string {
	t, ok := probe.NormalizeToken(r.URL.Query().Get("t"))
	if !ok || !p.keyring.Valid(t) {
		return ""
	}
	return t
}

func (p *probes) close() { p.closeOnce.Do(p.closeAll) }

func (p *probes) closeAll() {
	if p.httpSrv != nil {
		_ = p.httpSrv.Close()
	} else if p.httpLn != nil {
		_ = p.httpLn.Close()
	}
	if p.h3 != nil {
		_ = p.h3.Close()
	}
	if p.h3Conn != nil {
		_ = p.h3Conn.Close()
	}
	if p.quic != nil {
		_ = p.quic.Close()
	}
	if p.dns != nil {
		_ = p.dns.Close()
	}
	if p.dnsUDP != nil {
		_ = p.dnsUDP.Close()
	}
	if p.dnsTCP != nil {
		_ = p.dnsTCP.Close()
	}
	if p.stun != nil {
		_ = p.stun.Close()
	}
}
