// Command nunchi-server is the capture front server: it terminates TCP and TLS itself so that it
// can record TCP SYN, TLS ClientHello, HTTP/2 and HTTP/1.1 fingerprints, serves the collection API
// (POST /session, /plan, /collect, PUT /blobs/{sha256}, GET /conn) and writes evidence bundles.
// The active probes (STUN/TURN, the authoritative DNS of the resolver probe, CSS-only probes and
// HTTP/3 with QUIC Initial capture) run in it when their flags turn them on (probes.go), and -site
// serves the demo page on the same origin (site.go).
//
// When one of its listeners or probes ends on its own, the whole server stops with an error
// (modules.go).
//
// Subcommands:
//
//	nunchi-server [flags]                                 serve (see -h)
//	nunchi-server keygen -out key.pem [-pub pub.pem]      create an Ed25519 bundle signing key
//	nunchi-server bundle export -data DIR -sid SID -out PATH [-tar]
//	nunchi-server bundle verify [-pub pub.pem] DIR
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode"

	"github.com/redis/go-redis/v9"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/syncap"
)

// version and buildHash are overridden at build time with -ldflags "-X main.version=...".
var (
	version   = "0.0.0-dev"
	buildHash = "dev"
)

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "keygen":
			exit(keygen(os.Args[2:]))
			return
		case "bundle":
			exit(bundleCmd(os.Args[2:]))
			return
		}
	}
	exit(serve(os.Args[1:]))
}

func exit(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "nunchi-server:", err)
		os.Exit(1)
	}
}

type serveFlags struct {
	listen, listenPlain, tlsCert, tlsKey, tlsHosts string
	data, redisURL, redisPrefix                    string
	origin, envSpec, signKey, allowedOrigins       string
	synCapture, synInterface, logLevel             string
	replay, showVersion                            bool
	ip                                             ipintel.Config
	ipRefresh                                      time.Duration
	adminListen, adminTLSCert, adminTLSKey         string
	adminClientCA, adminTokenFile, statsOrigins    string
	statsTokenFile                                 string
	cookieSameSite, anomaliesScope                 string
	ipAttribution                                  []ingest.Attribution
	retention, retentionContributed, blobGrace     time.Duration
	redisWait                                      time.Duration
	sweepEvery, collectEvery                       time.Duration
	probes                                         probeFlags
	site                                           string
	rates                                          *ingest.Rates // of a test; no flag
	blobs                                          store.Blobs   // of a test; no flag
}

func serve(args []string) error {
	f, err := parseServe(args)
	if err != nil || f == nil {
		return err
	}
	var level slog.Level
	if err := level.UnmarshalText([]byte(f.logLevel)); err != nil {
		return err
	}
	log := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	context.AfterFunc(ctx, stop) // a second signal ends it at once
	return run(ctx, f, log, nil)
}

// parseServe parses the flags of the server. It returns nil when there is nothing to serve.
func parseServe(args []string) (*serveFlags, error) {
	var f serveFlags
	fs := flag.NewFlagSet("nunchi-server", flag.ContinueOnError)
	fs.StringVar(&f.listen, "listen", ":8443", "TLS address of the capture front server")
	fs.StringVar(&f.listenPlain, "listen-plain", "", "cleartext address for labs and replay (HTTP/1.1, h2c prior knowledge); empty disables")
	fs.StringVar(&f.tlsCert, "tls-cert", "", "PEM certificate chain; without it a self-signed lab certificate is generated")
	fs.StringVar(&f.tlsKey, "tls-key", "", "PEM private key of -tls-cert")
	fs.StringVar(&f.tlsHosts, "tls-hosts", "localhost,127.0.0.1,::1", "host names of the generated lab certificate")
	fs.StringVar(&f.data, "data", "nunchi-data", "directory of the content-addressed blob store and the bundle index")
	fs.StringVar(&f.redisURL, "redis", "", "Redis URL for the correlation state (redis://host:6379/0); empty keeps it in memory")
	fs.StringVar(&f.redisPrefix, "redis-prefix", "nunchi:", "key prefix in Redis")
	fs.DurationVar(&f.redisWait, "redis-wait", 2*time.Minute, "how long the server waits at start for Redis to answer: Redis may start after it, or still read its data (0: it asks once)")
	fs.StringVar(&f.origin, "origin", "visitor", "bundle origin: visitor, lab or synthetic")
	fs.StringVar(&f.envSpec, "env-spec", "", "environment spec (JSON, schemas/env-spec.schema.json) for lab and synthetic bundles")
	fs.StringVar(&f.signKey, "sign-key", "", "PKCS#8 PEM Ed25519 key that signs bundle Merkle roots (nunchi-server keygen)")
	fs.BoolVar(&f.replay, "replay", false, "ingest replay mode for tests and labs: accept replayed payloads (X-Nunchi-Replay) with their stored sid, nonce and time; every listener must be a loopback address")
	fs.StringVar(&f.allowedOrigins, "allowed-origins", "", "comma-separated origins allowed to call the API cross-origin")
	fs.DurationVar(&f.retention, "retention", 0, "how long a session's data is kept unless its visitor opted in (0: 1h for -origin visitor, else -retention-contributed)")
	fs.DurationVar(&f.retentionContributed, "retention-contributed", 30*24*time.Hour, "how long a session's data is kept once its visitor opted in to the research dataset (at most 30 days)")
	fs.DurationVar(&f.blobGrace, "blob-grace", time.Hour, "how long an unreferenced blob survives after it was last stored")
	fs.DurationVar(&f.sweepEvery, "sweep-every", time.Minute, "interval of the retention sweep")
	fs.DurationVar(&f.collectEvery, "collect-every", 10*time.Minute, "interval of blob collection")
	fs.StringVar(&f.cookieSameSite, "cookie-samesite", "lax", "SameSite of the session cookie: lax, strict, or none when the API is on another site than the page (implies Secure)")
	fs.StringVar(&f.anomaliesScope, "anomalies-scope", ingest.AnomaliesContributed, "sessions that /v1/anomalies lists: contributed (visitors who opted in to the research dataset) or retained (every session still kept)")
	fs.StringVar(&f.synCapture, "syn-capture", "auto", "TCP SYN capture: auto (when permitted), on or off; Linux only")
	fs.StringVar(&f.synInterface, "syn-interface", "", "interface for SYN capture (empty: all); prefer the one that holds the server's address. A bridge port or a macvlan's lower device also shows SYNs to other hosts, which the capture keeps apart")
	fs.StringVar(&f.ip.ASN, "ip-asn", "", "ASN source of net.ip.intel: MMDB (IPinfo Lite, DB-IP ASN Lite) or IPtoASN TSV, optionally gzip-compressed")
	fs.StringVar(&f.ip.Geo, "ip-geo", "", "geolocation source of net.ip.intel: MMDB (DB-IP City Lite, IPinfo Lite), optionally gzip-compressed")
	fs.Func("ip-asn-type", "`TYPE=FILE`: ASN list whose ASNs get asnType TYPE, e.g. hosting=bad-asn-list.csv (repeatable; the first match wins)", func(v string) error {
		src, err := ipintel.ParseSource(v)
		f.ip.ASNTypes = append(f.ip.ASNTypes, src)
		return err
	})
	fs.Func("ip-list", "`FIELD=FILE`: address list for the tor, vpn, proxy or hosting flag of net.ip.intel (repeatable; lists of one field are merged)", func(v string) error {
		src, err := ipintel.ParseSource(v)
		f.ip.Lists = append(f.ip.Lists, src)
		return err
	})
	fs.DurationVar(&f.ipRefresh, "ip-refresh", 10*time.Minute, "how often changed IP intelligence files are reloaded (0 disables)")
	fs.Func("ip-attribution", "`TEXT|URL|LICENSE`: a credit an IP data source requires, shown with the report's network layer (repeatable), e.g. \"IP Geolocation by DB-IP|https://db-ip.com|CC-BY-4.0\"", func(v string) error {
		parts := strings.SplitN(v, "|", 3)
		if parts[0] == "" {
			return errors.New("the attribution text is empty")
		}
		a := ingest.Attribution{Text: parts[0]}
		if len(parts) > 1 {
			a.URL = parts[1]
		}
		if len(parts) > 2 {
			a.License = parts[2]
		}
		f.ipAttribution = append(f.ipAttribution, a)
		return nil
	})
	fs.StringVar(&f.adminListen, "admin-listen", "", "address of the admin listener: the analysis hand-off and the operator endpoints (/v1/stats, /v1/anomalies); empty disables. A non-loopback address needs -admin-tls-cert, -admin-tls-key, and -admin-client-ca or -admin-token-file")
	fs.StringVar(&f.adminTLSCert, "admin-tls-cert", "", "PEM certificate chain of the admin listener")
	fs.StringVar(&f.adminTLSKey, "admin-tls-key", "", "PEM private key of -admin-tls-cert")
	fs.StringVar(&f.adminClientCA, "admin-client-ca", "", "PEM CA certificates that admin client certificates must chain to (mutual TLS)")
	fs.StringVar(&f.statsOrigins, "stats-origins", "", "comma-separated origins whose pages may read GET /v1/stats on the admin listener (a dashboard) with a bearer token; empty: none. No other admin route opens to them, /v1/anomalies included. Needs -admin-token-file or -stats-token-file, and no -admin-client-ca")
	fs.StringVar(&f.statsTokenFile, "stats-token-file", "", "file holding a second bearer token (at least 32 characters) that reads GET /v1/stats on the admin listener and nothing else, for a dashboard's page; "+statsTokenEnv+" may hold it instead. Empty: none")
	fs.StringVar(&f.adminTokenFile, "admin-token-file", "", "file holding the bearer token that admin clients must send (at least 32 characters); "+adminTokenEnv+" may hold it instead")
	f.probes.register(fs)
	fs.StringVar(&f.site, "site", "", "directory of a static site, such as the built demo page, to serve on the API's origin; empty disables. Its files are read at start. -allowed-origins must list that origin")
	fs.StringVar(&f.logLevel, "log-level", "info", "debug, info, warn or error")
	fs.BoolVar(&f.showVersion, "version", false, "print the version and exit")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil, nil
		}
		return nil, err
	}
	if f.showVersion {
		fmt.Printf("nunchi-server %s (%s, registry %s, %d signals)\n", version, buildHash, contract.RegistryVersion, len(contract.Signals))
		return nil, nil
	}
	return &f, nil
}

// instance is a running server, for tests.
type instance struct {
	*listeners
	probes *probes
	store  *store.Store
	svc    *ingest.Service
}

// run serves until ctx is done, or a part of the server ends. ready, when not nil, gets the
// server once everything listens.
func run(ctx context.Context, f *serveFlags, log *slog.Logger, ready func(*instance)) (err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if f.replay {
		if err := requireLoopback(append(f.probes.listenAddrs(), f.listen, f.listenPlain)...); err != nil {
			return err
		}
	}
	admin, err := adminSettings(*f)
	if err != nil {
		return err
	}
	probeSet, err := f.probes.settings()
	if err != nil {
		return err
	}
	origins, err := parseOrigins("-allowed-origins", f.allowedOrigins)
	if err != nil {
		return err
	}
	tel, err := startTelemetry(ctx, log)
	if err != nil {
		return err
	}
	defer stopTelemetry(tel, log)
	var static *site
	if f.site != "" {
		if len(origins) == 0 {
			return errors.New("-site needs -allowed-origins with the origin that the site is reached at, such as https://demo.example: the API refuses the choices and deletions of any other page")
		}
		if static, err = loadSite(f.site); err != nil {
			return err
		}
		log.Info("site", "dir", f.site, "files", len(static.files), "bytes", static.bytes)
	}
	tlsCfg, err := loadTLS(*f)
	if err != nil {
		return err
	}
	if f.tlsCert == "" && f.probes.probeHostPattern() != "" {
		log.Warn("browsers do not load the resolver probe from a certificate that the server made itself: give it one in -tls-cert")
	}
	if f.tlsCert == "" && f.probes.turnTLSListen != "" {
		log.Warn("browsers refuse TURN over TLS with a certificate that the server made itself: give it one in -tls-cert")
	}

	var ipIntel *ipintel.Resolver
	if !f.ip.Empty() {
		if ipIntel, err = ipintel.Open(f.ip); err != nil {
			return err
		}
		for _, src := range ipIntel.Sources() {
			log.Info("ip intelligence source", "field", src.Field, "value", src.Value, "file", src.Name,
				"format", src.Format, "entries", src.Entries, "updatedAt", src.UpdatedAt)
		}
		if f.ipRefresh > 0 {
			go refreshIPIntel(ctx, ipIntel, f.ipRefresh, log)
		}
	}

	// The admin listener answers from here on, and says that the server is starting until it is
	// ready. While the server waits for Redis, the worker in its network finds it so: a worker that
	// can connect to nobody for long takes that network for gone and ends
	// (analysis/docs/worker.md, --give-up-after).
	parts := newGroup(ctx, log)
	listeners := &listeners{}
	defer listeners.close()
	var adminSrv *adminServer
	if admin != nil {
		if err := listeners.bindAdmin(f.adminListen, admin); err != nil {
			return err
		}
		adminSrv = serveAdmin(ctx, listeners.admin, tel.HTTP("admin", ingest.AdminStarting(admin.token, admin.statsToken, admin.loopback, admin.statsOrigins)), parts, log)
		defer adminSrv.srv.Close()
	}

	st, closeStore, err := openStore(ctx, *f, tel.RedisHook(), log)
	if err != nil {
		if ctx.Err() != nil {
			return nil // it was stopped while it waited for Redis
		}
		return err
	}
	defer closeStore()

	// Every socket of the visitors is bound before anything is served on one of them, so that a
	// server that cannot have one of them does not start.
	if err := listeners.bind(f); err != nil {
		return err
	}
	prb, err := openProbes(probeSet, st, listeners.tls.Addr().(*net.TCPAddr).Port, tlsCfg, tel.TURN(), log)
	if err != nil {
		return err
	}
	defer prb.close()

	if f.replay {
		log.Warn("ingest replay mode: replayed payloads are accepted from loopback clients")
	}
	cfg := ingest.Config{
		Origin: f.origin, Server: contract.Build{Version: version, BuildHash: buildHash},
		ReplayMode: f.replay, IndexDir: filepath.Join(f.data, "bundles"), Logger: log,
	}
	cfg.AllowedOrigins = origins
	if admin != nil {
		cfg.StatsOrigins, cfg.StatsToken = admin.statsOrigins, admin.statsToken
	}
	switch f.cookieSameSite {
	case "lax":
		cfg.CookieSameSite = http.SameSiteLaxMode
	case "strict":
		cfg.CookieSameSite = http.SameSiteStrictMode
	case "none":
		cfg.CookieSameSite = http.SameSiteNoneMode
	default:
		return fmt.Errorf("-cookie-samesite must be lax, strict or none, not %q", f.cookieSameSite)
	}
	cfg.AnomaliesScope = f.anomaliesScope
	cfg.Probes, cfg.AltSvc = prb.params, prb.altSvc
	if f.rates != nil {
		cfg.Rates = *f.rates
	}
	cfg.IPAttribution = f.ipAttribution
	if ipIntel != nil {
		cfg.IPIntel = ipIntel
	}
	cfg.Retention, cfg.RetentionContributed, cfg.BlobGrace = f.retention, f.retentionContributed, f.blobGrace
	if f.sweepEvery <= 0 || f.collectEvery <= 0 {
		return errors.New("-sweep-every and -collect-every must be positive")
	}
	if f.envSpec != "" {
		env, err := os.ReadFile(f.envSpec)
		if err != nil {
			return err
		}
		if _, err := canonjson.Canonicalize(env); err != nil {
			return fmt.Errorf("%s is not I-JSON: %w", f.envSpec, err)
		}
		cfg.Env = env
	}
	if f.signKey != "" {
		if cfg.Signer, err = bundle.LoadSigner(f.signKey); err != nil {
			return err
		}
		log.Info("bundles are signed", "keyId", cfg.Signer.KeyID)
	}
	svc, err := ingest.New(cfg, st)
	if err != nil {
		return err
	}

	go svc.RunMaintenance(ctx, f.sweepEvery, f.collectEvery)
	mux := http.NewServeMux()
	svc.Register(mux)
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) { w.Write([]byte("ok\n")) })
	if static != nil {
		mux.Handle("GET /", svc.Counted(static)) // every other route is narrower
	}
	handler := tel.HTTP("api", prb.register(mux, svc))

	syn, err := openSYN(*f, log)
	if err != nil {
		return err
	}
	fcfg := front.Config{TLSConfig: tlsCfg, Handler: handler, Recorder: st, OnOpen: svc.TrackConn, OnClose: svc.ForgetConn,
		Admit: svc.AdmitConn, AdmitCapture: svc.AdmitCapture, Unrecorded: prb.unrecorded, Logger: log}
	if ipIntel != nil {
		fcfg.IPIntel = ipIntel
	}
	countConnections(&fcfg, tel.Front())
	if syn != nil {
		fcfg.SYN = syn
		go func() {
			if err := syn.Run(ctx); err != nil {
				log.Error("SYN capture stopped", "err", err)
			}
		}()
	}
	srv, err := front.New(fcfg)
	if err != nil {
		return err
	}
	if err := prb.openHTTP3(st, tlsCfg, handler, svc, srv, tel.Front()); err != nil {
		return err
	}

	ln := listeners.tls
	log.Info("serving", "tls", ln.Addr().String(), "version", version, "registry", contract.RegistryVersion)
	prb.logStart()
	parts.start(module{"tls listener", func(ctx context.Context) error { return srv.ServeTLS(ctx, ln) }})
	if pln := listeners.plain; pln != nil {
		log.Warn("cleartext listener enabled (labs and replay only)", "addr", pln.Addr().String())
		parts.start(module{"cleartext listener", func(ctx context.Context) error { return srv.ServePlain(ctx, pln) }})
	}
	for _, m := range prb.modules() {
		parts.start(m)
	}
	if adminSrv != nil {
		adminSrv.answer(tel.HTTP("admin", svc.AdminHandler(admin.token, admin.loopback)))
		log.Info("admin listener", "addr", listeners.admin.Addr().String(), "tls", admin.tls != nil,
			"clientCertificates", admin.tls != nil && admin.tls.ClientCAs != nil, "token", admin.token != "",
			"statsToken", admin.statsToken != "", "statsOrigins", len(admin.statsOrigins))
		if len(admin.statsOrigins) > 0 && admin.statsToken == "" {
			log.Warn("-stats-origins without -stats-token-file: a dashboard's page needs the admin token, which exports bundles and writes; give it a stats token instead")
		}
	}
	if ready != nil {
		ready(&instance{listeners, prb, st, svc})
	}
	select {
	case <-ctx.Done():
	case err = <-parts.ended:
		log.Error("a part of the server ended, and the server with it", "err", err)
	}
	cancel()
	sctx, scancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer scancel()
	err = errors.Join(err, srv.Shutdown(sctx))
	if adminSrv != nil {
		err = errors.Join(err, adminSrv.srv.Shutdown(sctx))
	}
	// The probes write what they still hold to the store, which closes after them.
	return errors.Join(err, parts.wait(sctx))
}

// parseOrigins reads -allowed-origins. The list is compared with the Origin header that browsers
// send, as it is, so an entry that no browser sends stops the server at start.
func parseOrigins(flag, list string) ([]string, error) {
	origins := splitList(list)
	for _, o := range origins {
		u, err := url.Parse(o)
		if err != nil || u.Scheme == "" || u.Hostname() == "" {
			return nil, fmt.Errorf("%s: %q is no origin, such as https://demo.example or https://demo.example:8443", flag, o)
		}
		host := u.Host
		if port := u.Port(); port == "" || u.Scheme == "https" && port == "443" || u.Scheme == "http" && port == "80" {
			host = strings.TrimSuffix(strings.TrimSuffix(host, port), ":")
		}
		if want := strings.ToLower(u.Scheme + "://" + host); o != want || !isASCII(o) {
			return nil, fmt.Errorf("%s: no browser sends the origin %q; the nearest one is %q", flag, o, want)
		}
	}
	return origins, nil
}

func isASCII(s string) bool {
	return !strings.ContainsFunc(s, func(r rune) bool { return r > unicode.MaxASCII })
}

// listeners are the TCP sockets of the server.
type listeners struct{ tls, plain, admin net.Listener }

// bind binds the sockets that visitors reach.
func (l *listeners) bind(f *serveFlags) (err error) {
	if l.tls, err = net.Listen("tcp", f.listen); err != nil {
		return err
	}
	if f.listenPlain != "" {
		l.plain, err = net.Listen("tcp", f.listenPlain)
	}
	return err
}

// bindAdmin binds the socket of the admin listener.
func (l *listeners) bindAdmin(addr string, admin *adminConfig) (err error) {
	if l.admin, err = net.Listen("tcp", addr); err != nil {
		return err
	}
	if admin.tls != nil {
		l.admin = tls.NewListener(l.admin, admin.tls)
	}
	return nil
}

func (l *listeners) close() {
	for _, ln := range []net.Listener{l.tls, l.plain, l.admin} {
		if ln != nil {
			_ = ln.Close()
		}
	}
}

// adminServer is the admin listener at work. What it answers can change while it works.
type adminServer struct {
	srv     *http.Server
	handler atomic.Pointer[http.Handler]
}

// serveAdmin serves the admin listener as a module of parts, with first until answer names another
// handler.
func serveAdmin(ctx context.Context, ln net.Listener, first http.Handler, parts *group, log *slog.Logger) *adminServer {
	a := &adminServer{}
	a.answer(first)
	a.srv = &http.Server{
		Handler: a, ReadHeaderTimeout: 10 * time.Second,
		BaseContext: func(net.Listener) context.Context { return ctx }, // ends long polls at shutdown
		ErrorLog:    slog.NewLogLogger(log.Handler(), slog.LevelDebug),
	}
	parts.start(module{"admin listener", func(context.Context) error {
		if err := a.srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}})
	return a
}

// answer has the listener answer with h from now on.
func (a *adminServer) answer(h http.Handler) { a.handler.Store(&h) }

func (a *adminServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	(*a.handler.Load()).ServeHTTP(w, r)
}

// adminTokenEnv names the environment variable that may hold the admin bearer token, so that it
// stays out of command lines and files in the repository.
const (
	adminTokenEnv = "NUNCHI_ADMIN_TOKEN"
	statsTokenEnv = "NUNCHI_STATS_TOKEN"
)

// adminConfig is the validated configuration of the admin listener.
type adminConfig struct {
	tls   *tls.Config
	token string
	// statsToken reads GET /v1/stats and nothing else (-stats-token-file).
	statsToken string
	// loopback makes the handler refuse requests for a non-loopback Host (DNS rebinding).
	loopback bool
	// statsOrigins may read GET /v1/stats from their pages (-stats-origins).
	statsOrigins []string
}

// readToken reads a bearer token from its flag's file or its environment variable, which may not
// both be set. An empty result means none; one that is set has at least 32 characters.
func readToken(what, flag, file, env string) (string, error) {
	var token string
	switch value := os.Getenv(env); {
	case file != "" && value != "":
		return "", fmt.Errorf("give the %s token in %s or %s, not both", what, flag, env)
	case file != "":
		data, err := os.ReadFile(file)
		if err != nil {
			return "", err
		}
		token = strings.TrimSpace(string(data))
	case value != "":
		token = strings.TrimSpace(value)
	}
	if token != "" && len(token) < 32 {
		return "", fmt.Errorf("the %s token must have at least 32 characters", what)
	}
	return token, nil
}

// adminSettings validates the admin flags before anything starts. A listener on a loopback address
// may run without TLS or client authentication; any other address needs TLS and either client
// certificates or a bearer token.
func adminSettings(f serveFlags) (*adminConfig, error) {
	if f.adminListen == "" {
		if f.adminTLSCert != "" || f.adminTLSKey != "" || f.adminClientCA != "" || f.adminTokenFile != "" {
			return nil, errors.New("the -admin-* flags need -admin-listen")
		}
		if f.statsOrigins != "" || f.statsTokenFile != "" || os.Getenv(statsTokenEnv) != "" {
			return nil, errors.New("-stats-origins and -stats-token-file need -admin-listen: /v1/stats is served there")
		}
		return nil, nil
	}
	origins, err := parseOrigins("-stats-origins", f.statsOrigins)
	if err != nil {
		return nil, err
	}
	a := &adminConfig{statsOrigins: origins}
	if a.token, err = readToken("admin", "-admin-token-file", f.adminTokenFile, adminTokenEnv); err != nil {
		return nil, err
	}
	if a.statsToken, err = readToken("stats", "-stats-token-file", f.statsTokenFile, statsTokenEnv); err != nil {
		return nil, err
	}
	switch {
	case a.statsToken != "" && a.statsToken == a.token:
		return nil, errors.New("the stats token must differ from the admin token: it reads /v1/stats alone")
	case len(origins) > 0 && a.token == "" && a.statsToken == "":
		// A page of another origin would read the statistics with no credentials at all.
		return nil, errors.New("-stats-origins needs -admin-token-file or -stats-token-file: a page reads /v1/stats with a bearer token")
	case len(origins) > 0 && f.adminClientCA != "":
		// A page sends no client certificate to another origin without credentials mode, which the
		// listener does not allow, so its preflight fails in the TLS handshake.
		return nil, errors.New("-stats-origins does not work with -admin-client-ca: a page sends no client certificate to another origin")
	}
	switch {
	case (f.adminTLSCert == "") != (f.adminTLSKey == ""):
		return nil, errors.New("-admin-tls-cert and -admin-tls-key go together")
	case f.adminTLSCert != "":
		cert, err := tls.LoadX509KeyPair(f.adminTLSCert, f.adminTLSKey)
		if err != nil {
			return nil, err
		}
		a.tls = &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}
		if f.adminClientCA != "" {
			pem, err := os.ReadFile(f.adminClientCA)
			if err != nil {
				return nil, err
			}
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(pem) {
				return nil, fmt.Errorf("%s holds no PEM certificate", f.adminClientCA)
			}
			a.tls.ClientCAs, a.tls.ClientAuth = pool, tls.RequireAndVerifyClientCert
		}
	case f.adminClientCA != "":
		return nil, errors.New("-admin-client-ca needs -admin-tls-cert and -admin-tls-key")
	}
	loopback, err := isLoopback(f.adminListen)
	if err != nil {
		return nil, err
	}
	a.loopback = loopback
	if !loopback && (a.tls == nil || (a.tls.ClientCAs == nil && a.token == "")) {
		return nil, fmt.Errorf("the admin listener %s is not on a loopback address: it needs -admin-tls-cert and -admin-tls-key, and -admin-client-ca or -admin-token-file", f.adminListen)
	}
	return a, nil
}

// refreshIPIntel reloads changed IP intelligence files until ctx is done. Replace the files
// atomically (write, then rename) so that a reload never reads a partial file.
func refreshIPIntel(ctx context.Context, r *ipintel.Resolver, every time.Duration, log *slog.Logger) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := r.Refresh(); err != nil {
				log.Error("reload ip intelligence sources; the previous data stays in use", "err", err)
			}
		}
	}
}

// requireLoopback refuses replay mode on any listener that is not bound to a loopback address
// (docs/specs/evidence-bundle.md, "Ingest replay mode").
func requireLoopback(addrs ...string) error {
	for _, addr := range addrs {
		if addr == "" {
			continue
		}
		loopback, err := isLoopback(addr)
		if err != nil {
			return err
		}
		if !loopback {
			return fmt.Errorf("replay mode needs loopback listeners, not %q", addr)
		}
	}
	return nil
}

// isLoopback reports whether a listen address binds a loopback interface only.
func isLoopback(addr string) (bool, error) {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return false, err
	}
	if host == "localhost" {
		return true, nil
	}
	ip, err := netip.ParseAddr(host)
	return err == nil && ip.IsLoopback(), nil
}

func openStore(ctx context.Context, f serveFlags, hook redis.Hook, log *slog.Logger) (*store.Store, func(), error) {
	blobs := f.blobs
	if blobs == nil {
		dir, err := store.NewFSBlobs(filepath.Join(f.data, "blobs"))
		if err != nil {
			return nil, nil, err
		}
		blobs = dir
	}
	// A session takes probe observations for as long as its data is kept without an opt-in.
	opt := store.Options{VisitTTL: ingest.DefaultRetention(f.origin, f.retention, f.retentionContributed)}
	if f.redisURL == "" {
		return store.New(store.NewMemoryBackend(nil), blobs, opt), func() {}, nil
	}
	ropt, err := redis.ParseURL(f.redisURL)
	if err != nil {
		return nil, nil, err
	}
	ropt.ContextTimeoutEnabled = true // a deadline of a request's context holds for Redis, too
	client := redis.NewClient(ropt)
	if hook != nil {
		client.AddHook(hook)
	}
	if err := waitForRedis(ctx, client, f.redisWait, log); err != nil {
		client.Close()
		return nil, nil, fmt.Errorf("redis: %w", err)
	}
	return store.New(store.NewRedisBackend(client, f.redisPrefix), blobs, opt), func() { client.Close() }, nil
}

// waitForRedis asks Redis whether it is there until it answers, for as long as wait. Docker starts
// the containers of a machine that boots in no order, and without Compose's depends_on: Redis may
// not listen yet, or still read its append-only file, which takes a while when it holds a few GB. A
// server that ended then would take the network of the worker, which is the server's, with it
// (deploy/README.md, "The worker's network"). An answer that is an error of another kind, such as
// one about a password, ends the wait at once.
func waitForRedis(ctx context.Context, client *redis.Client, wait time.Duration, log *slog.Logger) error {
	start := time.Now()
	for delay := 100 * time.Millisecond; ; delay = min(2*delay, 2*time.Second) {
		pctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := client.Ping(pctx).Err()
		cancel()
		switch {
		case err == nil:
			if waited := time.Since(start); waited > time.Second {
				log.Info("redis answers", "after", waited.Round(time.Second).String())
			}
			return nil
		case ctx.Err() != nil:
			return ctx.Err()
		case !redisMayAnswerLater(err) || time.Since(start)+delay > wait:
			return err
		case delay == 100*time.Millisecond:
			log.Warn("redis does not answer yet; the server waits for it", "err", err, "wait", wait.String())
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(delay):
		}
	}
}

// redisMayAnswerLater tells whether Redis may answer later what it did not answer now: it gave no
// answer, or said that it loads its data.
func redisMayAnswerLater(err error) bool {
	var reply redis.Error
	return !errors.As(err, &reply) || strings.HasPrefix(reply.Error(), "LOADING ")
}

func loadTLS(f serveFlags) (*tls.Config, error) {
	var cert tls.Certificate
	var err error
	probeHosts := f.probes.probeHostPattern()
	if f.tlsCert != "" {
		cert, err = tls.LoadX509KeyPair(f.tlsCert, f.tlsKey)
	} else {
		hosts := strings.Split(f.tlsHosts, ",")
		if probeHosts != "" {
			hosts = append(hosts, probeHosts)
		}
		cert, err = front.SelfSigned(hosts)
	}
	if err == nil {
		err = checkProbeCertificate(cert, probeHosts)
	}
	if err != nil {
		return nil, err
	}
	return &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS10}, nil
}

func openSYN(f serveFlags, log *slog.Logger) (*syncap.Capturer, error) {
	if f.synCapture == "off" {
		return nil, nil
	}
	var ports []uint16
	for _, addr := range []string{f.listen, f.listenPlain} {
		if addr == "" {
			continue
		}
		_, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		p, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return nil, err
		}
		ports = append(ports, uint16(p))
	}
	c, err := syncap.Open(syncap.Config{Interface: f.synInterface, Ports: ports, Logger: log})
	if err != nil {
		if f.synCapture == "on" {
			return nil, err
		}
		log.Warn("TCP SYN capture disabled", "err", err)
		return nil, nil
	}
	return c, nil
}

func keygen(args []string) error {
	fs := flag.NewFlagSet("keygen", flag.ContinueOnError)
	out := fs.String("out", "", "file for the PKCS#8 PEM private key (must not exist)")
	pubOut := fs.String("pub", "", "file for the PKIX PEM public key (optional)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *out == "" {
		return errors.New("keygen: -out is required")
	}
	key, err := bundle.GenerateKey()
	if err != nil {
		return err
	}
	file, err := os.OpenFile(*out, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	if _, err := file.Write(key); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	s, err := bundle.LoadSigner(*out)
	if err != nil {
		return err
	}
	if *pubOut != "" {
		pub, err := bundle.PublicKeyPEM(s.Public())
		if err != nil {
			return err
		}
		if err := os.WriteFile(*pubOut, pub, 0o644); err != nil {
			return err
		}
	}
	fmt.Println("keyId", s.KeyID)
	return nil
}

func bundleCmd(args []string) error {
	if len(args) == 0 {
		return errors.New("bundle: export or verify")
	}
	switch args[0] {
	case "export":
		fs := flag.NewFlagSet("bundle export", flag.ContinueOnError)
		data := fs.String("data", "nunchi-data", "data directory of the server")
		sid := fs.String("sid", "", "session id")
		out := fs.String("out", "", "output directory, or file with -tar")
		asTar := fs.Bool("tar", false, "write a deterministic tar archive instead of a directory")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if *sid == "" || *out == "" {
			return errors.New("bundle export: -sid and -out are required")
		}
		blobs, err := store.NewFSBlobs(filepath.Join(*data, "blobs"))
		if err != nil {
			return err
		}
		digest, err := ingest.IndexedManifest(filepath.Join(*data, "bundles"), *sid)
		if err != nil {
			return err
		}
		ctx := context.Background()
		raw, err := blobs.Get(ctx, digest)
		if err != nil {
			return err
		}
		var m contract.BundleManifest
		if err := json.Unmarshal(raw, &m); err != nil {
			return err
		}
		if *asTar {
			file, err := os.OpenFile(*out, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
			if err != nil {
				return err
			}
			if err := bundle.WriteTar(ctx, file, &m, blobs); err != nil {
				file.Close()
				return err
			}
			return file.Close()
		}
		return bundle.ExportDir(ctx, &m, blobs, *out)
	case "verify":
		fs := flag.NewFlagSet("bundle verify", flag.ContinueOnError)
		pubFile := fs.String("pub", "", "PKIX PEM public key; without it only the Merkle root is checked")
		if err := fs.Parse(args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 1 {
			return errors.New("bundle verify: one bundle directory expected")
		}
		var pub []byte
		if *pubFile != "" {
			var err error
			if pub, err = os.ReadFile(*pubFile); err != nil {
				return err
			}
		}
		var key []byte
		if pub != nil {
			k, err := bundle.ParsePublicKeyPEM(pub)
			if err != nil {
				return err
			}
			key = k
		}
		m, err := bundle.ReadDir(fs.Arg(0), key)
		if err != nil {
			return err
		}
		// The root covers every manifest field; only a signature makes the fields trustworthy.
		how := "consistent but unsigned: pass -pub to authenticate it"
		if key != nil {
			how = "signed by key " + bundle.KeyID(key)
		}
		fmt.Printf("ok (%s): session %s, %d files, %d segments, merkle root %s\n", how, m.SessionID, len(m.Files), len(m.Segments), m.MerkleRoot)
		return nil
	}
	return fmt.Errorf("bundle: unknown subcommand %q", args[0])
}
