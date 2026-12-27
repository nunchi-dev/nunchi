package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/miekg/dns"
	"github.com/pion/logging"
	"github.com/pion/turn/v4"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/stun"
)

const (
	pageOrigin = "https://www.nunchi.test"
	testZone   = "probe.nunchi.test"
)

var (
	repoRoot    = filepath.Join("..", "..", "..")
	testCatalog = filepath.Join(repoRoot, "packages", "css-probes", "generated", "nunchi-css.v1.json")
)

// testServer is a server that runs on loopback until its test ends.
type testServer struct {
	*instance
	t    *testing.T
	logs *lockedBuffer
	stop func() error // once; the error that run returned
	from net.IP       // the address of its clients
}

// as returns the server for clients of another address.
func (s *testServer) as(from string) *testServer {
	other := *s
	other.from = net.ParseIP(from)
	return &other
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.String()
}

// allProbes turns every probe on.
func allProbes() []string {
	return []string{
		"-stun-listen", "127.0.0.1:0,127.0.0.1:0", "-dns-listen", "127.0.0.1:0", "-dns-zone", testZone, "-dns-a", "127.0.0.1",
		"-css-catalog", testCatalog, "-h3-listen", "127.0.0.1:0",
	}
}

func startServer(t *testing.T, rates *ingest.Rates, args ...string) *testServer {
	t.Helper()
	f, err := parseServe(append([]string{"-listen", "127.0.0.1:0", "-data", t.TempDir(), "-syn-capture", "off",
		"-allowed-origins", pageOrigin, "-sweep-every", "200ms"}, args...))
	if err != nil {
		t.Fatal(err)
	}
	f.rates = rates
	f.blobs = store.NewMemoryBlobs() // some tests measure time, and the disk is everyone's
	s := &testServer{t: t, logs: &lockedBuffer{}, from: net.IPv4(127, 0, 0, 1)}
	ctx, cancel := context.WithCancel(context.Background())
	ready, done := make(chan *instance, 1), make(chan error, 1)
	go func() {
		done <- run(ctx, f, slog.New(slog.NewTextHandler(s.logs, nil)), func(in *instance) { ready <- in })
	}()
	s.stop = sync.OnceValue(func() error {
		cancel()
		select {
		case err := <-done:
			return err
		case <-time.After(30 * time.Second):
			return errors.New("the server does not stop")
		}
	})
	select {
	case s.instance = <-ready:
	case err := <-done:
		cancel()
		t.Fatalf("the server does not start: %v", err)
	}
	t.Cleanup(func() {
		if err := s.stop(); err != nil {
			t.Error(err)
		}
		if t.Failed() {
			t.Logf("server log:\n%s", s.logs)
		}
	})
	return s
}

// browser is a client with a cookie jar of its own, over TCP and over HTTP/3.
type browser struct {
	t        *testing.T
	s        *testServer
	tcp, udp *http.Client
}

// browser returns a new browser at the address of s.
func (s *testServer) browser() *browser {
	s.t.Helper()
	jar, _ := cookiejar.New(nil)
	conf := &tls.Config{InsecureSkipVerify: true}
	h2 := &http.Transport{TLSClientConfig: conf, ForceAttemptHTTP2: true, DialContext: s.dialer("tcp").DialContext}
	h3 := &http3.Transport{TLSClientConfig: conf}
	s.t.Cleanup(func() { h2.CloseIdleConnections(); h3.Close() })
	if s.probes.h3Conn != nil {
		pc, err := net.ListenUDP("udp", &net.UDPAddr{IP: s.from})
		if err != nil {
			s.t.Fatal(err)
		}
		tr := &quic.Transport{Conn: pc}
		h3.Dial = func(ctx context.Context, addr string, tlsConf *tls.Config, conf *quic.Config) (*quic.Conn, error) {
			to, err := net.ResolveUDPAddr("udp", addr)
			if err != nil {
				return nil, err
			}
			return tr.DialEarly(ctx, to, tlsConf, conf)
		}
		s.t.Cleanup(func() { h3.Close(); tr.Close(); pc.Close() })
	}
	return &browser{t: s.t, s: s, tcp: &http.Client{Transport: h2, Jar: jar, Timeout: 20 * time.Second},
		udp: &http.Client{Transport: h3, Jar: jar, Timeout: 20 * time.Second}}
}

func (s *testServer) dialer(network string) *net.Dialer {
	if network == "udp" {
		return &net.Dialer{LocalAddr: &net.UDPAddr{IP: s.from}}
	}
	return &net.Dialer{LocalAddr: &net.TCPAddr{IP: s.from}}
}

func (b *browser) url(client *http.Client, path string) string {
	if client != nil && client == b.udp {
		return "https://" + b.s.probes.h3Conn.LocalAddr().String() + path
	}
	return "https://" + b.s.listeners.tls.Addr().String() + path
}

type answer struct {
	status int
	proto  string
	header http.Header
	body   []byte
}

// call sends a request as a page of pageOrigin does.
func (b *browser) call(client *http.Client, method, path string, body []byte, hdr ...string) answer {
	b.t.Helper()
	a, err := b.try(client, method, path, body, hdr...)
	if err != nil {
		b.t.Fatalf("%s %s: %v", method, path, err)
	}
	return a
}

// try sends a request. http3's client closes its connection once the server has told it to send no
// more requests (GOAWAY), also under one that it has just begun: that is sent again on another
// connection, as browsers do. When the server closes it, that counts as a failure.
func (b *browser) try(client *http.Client, method, path string, body []byte, hdr ...string) (a answer, err error) {
	for range 5 {
		a, err = b.once(client, method, path, body, hdr...)
		if ended, ok := errors.AsType[*http3.Error](err); !ok || ended.Remote || ended.ErrorCode != http3.ErrCodeNoError {
			break
		}
	}
	return a, err
}

func (b *browser) once(client *http.Client, method, path string, body []byte, hdr ...string) (answer, error) {
	req, err := http.NewRequest(method, b.url(client, path), bytes.NewReader(body))
	if err != nil {
		return answer{}, err
	}
	req.Header.Set("Origin", pageOrigin)
	req.Header.Set("Content-Type", "application/json")
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	resp, err := client.Do(req)
	if err != nil {
		return answer{}, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	return answer{resp.StatusCode, resp.Proto, resp.Header, data}, err
}

func (b *browser) session(client *http.Client) ingest.SessionResponse {
	b.t.Helper()
	a := b.call(client, http.MethodPost, "/session", nil)
	var s ingest.SessionResponse
	if a.status != http.StatusOK || json.Unmarshal(a.body, &s) != nil {
		b.t.Fatalf("POST /session = %d %s", a.status, a.body)
	}
	return s
}

// example returns an example document of the schemas with members replaced.
func example(t *testing.T, name string, members map[string]any) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(repoRoot, "schemas", "examples", name))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	for k, v := range members {
		if v == nil {
			delete(doc, k)
		} else {
			doc[k] = v
		}
	}
	out, _ := json.Marshal(doc)
	return out
}

func (b *browser) plan(client *http.Client, s ingest.SessionResponse) contract.CollectionPlan {
	b.t.Helper()
	a := b.call(client, http.MethodPost, "/plan", example(b.t, "plan-request.example.json", map[string]any{"sid": s.SID, "nonce": s.Nonce, "lastPlanId": nil}))
	var p contract.CollectionPlan
	if a.status != http.StatusOK || json.Unmarshal(a.body, &p) != nil {
		b.t.Fatalf("POST /plan = %d %s", a.status, a.body)
	}
	return p
}

func (b *browser) collect(client *http.Client, s ingest.SessionResponse) {
	b.t.Helper()
	signals := []map[string]any{{"id": "env.navigator", "v": 1, "ctx": "window", "ok": true, "err": nil, "ms": 1, "raw": map[string]any{"userAgent": "x"}}}
	a := b.call(client, http.MethodPost, "/collect", example(b.t, "collect-payload.example.json", map[string]any{
		"sid": s.SID, "nonce": s.Nonce, "mode": "full", "planId": nil, "blobs": nil, "signals": signals,
	}))
	if a.status != http.StatusOK {
		b.t.Fatalf("POST /collect = %d %s", a.status, a.body)
	}
}

// resolve asks the server's DNS for a name, as a resolver does.
func (s *testServer) resolve(network, name string) (*dns.Msg, error) {
	m := new(dns.Msg)
	m.SetQuestion(dns.Fqdn(name), dns.TypeA)
	r, _, err := (&dns.Client{Net: network, Dialer: s.dialer(network), Timeout: 2 * time.Second}).Exchange(m, s.probes.dnsUDP.LocalAddr().String())
	return r, err
}

// fetch loads a URL of a probe host from the TLS listener. host is the Host that the request
// names, the URL's when empty.
func (s *testServer) fetch(raw, host string, h2 bool) (*http.Response, error) {
	tr := &http.Transport{
		TLSClientConfig:   &tls.Config{InsecureSkipVerify: true},
		ForceAttemptHTTP2: h2,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return s.dialer("tcp").DialContext(ctx, "tcp", s.listeners.tls.Addr().String())
		},
	}
	if !h2 {
		tr.TLSNextProto = map[string]func(string, *tls.Conn) http.RoundTripper{}
	}
	defer tr.CloseIdleConnections()
	req, err := http.NewRequest(http.MethodGet, raw, nil)
	if err != nil {
		return nil, err
	}
	req.Host = host
	resp, err := (&http.Client{Transport: tr, Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	resp.Body = io.NopCloser(bytes.NewReader(body))
	return resp, err
}

// gather sends what a browser that gathers ICE candidates sends to each of a plan's servers, from
// a socket of its own for each. The sockets stay open until the last server is asked, so that no
// two of them get the same port and each server sees another mapped address.
func (s *testServer) gather(servers []contract.ICEServer) error {
	var conns []*net.UDPConn
	defer func() {
		for _, conn := range conns {
			conn.Close()
		}
	}()
	for _, u := range servers[1].URLs {
		addr := strings.TrimSuffix(strings.TrimPrefix(u, "turn:"), "?transport=udp")
		conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: s.from})
		if err != nil {
			return err
		}
		conns = append(conns, conn)
		quiet := logging.NewDefaultLoggerFactory()
		quiet.Writer = io.Discard
		c, err := turn.NewClient(&turn.ClientConfig{STUNServerAddr: addr, TURNServerAddr: addr, Conn: conn, LoggerFactory: quiet,
			Username: servers[1].Username, Password: servers[1].Credential, Realm: "nunchi"})
		if err != nil {
			return err
		}
		err = func() error {
			defer c.Close()
			if err := c.Listen(); err != nil {
				return err
			}
			to, err := net.ResolveUDPAddr("udp", addr)
			if err != nil {
				return err
			}
			if _, err := c.SendBindingRequestTo(to); err != nil {
				return err
			}
			if _, err := c.Allocate(); err == nil || !strings.Contains(err.Error(), "486") {
				return fmt.Errorf("Allocate = %v, want 486: it relays to nobody", err)
			}
			return nil
		}()
		if err != nil {
			return err
		}
	}
	return nil
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(15 * time.Second); !cond(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("%s: not within 15 s", what)
		}
	}
}

// observed returns how many observations of each type a session has, as "<kind>/<type>".
func (s *testServer) observed(sid string) map[string]int {
	s.t.Helper()
	obs, err := s.store.SessionObservations(context.Background(), sid)
	if err != nil {
		s.t.Fatal(err)
	}
	out := map[string]int{}
	for _, o := range obs {
		var d struct{ Type string }
		_ = json.Unmarshal(o.Data, &d)
		out[o.Kind+"/"+d.Type]++
	}
	return out
}

// probeVisit does what the page of a visit does: it asks for a plan over HTTP/3, fires its probes
// and waits until the server has recorded them.
func (b *browser) probeVisit(sess ingest.SessionResponse) contract.CollectionPlan {
	b.t.Helper()
	plan := b.plan(b.udp, sess)
	if plan.Probes == nil || len(plan.Probes.ICEServers) != 2 || plan.Probes.ResolverProbeURL == "" || plan.Probes.CSSProbeStylesheetURL == "" {
		b.t.Fatalf("the plan's probes %+v", plan.Probes)
	}
	b.fireProbes(plan)
	eventually(b.t, "the probes are recorded", func() bool {
		n := b.s.observed(sess.SID)
		return n["dns/query"] > 0 && n["dns/fetch"] > 0 && n["stun/message"] > 1 && n["stun/turn-auth"] > 1 && n["css-probes/stylesheet"] > 0 && n["css-probes/hit"] > 1
	})
	return plan
}

func (b *browser) fireProbes(plan contract.CollectionPlan) {
	b.t.Helper()
	if err := b.s.gather(plan.Probes.ICEServers); err != nil {
		b.t.Error(err)
	}
	u, err := url.Parse(plan.Probes.ResolverProbeURL)
	if err != nil {
		b.t.Fatal(err)
	}
	if _, err := b.s.resolve("udp", u.Hostname()); err != nil {
		b.t.Error(err)
	}
	if _, err := b.s.fetch(u.String(), "", true); err != nil {
		b.t.Error(err)
	}
	css := "/" + plan.Probes.CSSProbeStylesheetURL // relative to /plan
	b.call(b.tcp, http.MethodGet, css, nil)
	for _, bit := range []string{"0", "1"} {
		b.call(b.udp, http.MethodGet, strings.TrimSuffix(css, "s.css")+"h/"+bit, nil)
	}
}

// files returns the files of a session's bundle.
func (s *testServer) files(sid string) map[string][]byte {
	s.t.Helper()
	ctx := context.Background()
	m, ok, err := s.svc.Manifest(ctx, sid)
	if err != nil || !ok {
		s.t.Fatalf("the manifest of %s: %v %v", sid, ok, err)
	}
	out := map[string][]byte{}
	for _, f := range m.Files {
		if out[f.Path], err = s.store.Blobs().Get(ctx, f.SHA256); err != nil {
			s.t.Fatal(err)
		}
	}
	return out
}

// A visit to a server that runs every probe: its bundle holds what each recorded, and its report
// shows it.
func TestVisitWithProbes(t *testing.T) {
	s := startServer(t, nil, allProbes()...)
	b := s.browser()
	sess := b.session(b.tcp)
	b.probeVisit(sess)
	b.collect(b.udp, sess)

	files := s.files(sess.SID)
	for path, wants := range map[string][]string{
		"network/dns.jsonl":         {`"type":"query"`, `"type":"fetch"`, `"seq":1`, testZone},
		"network/stun.jsonl":        {`"type":"message"`, `"type":"turn-auth"`},
		"network/css-probes.jsonl":  {`"type":"stylesheet"`, `"type":"hit"`, `"proto":"HTTP/3.0"`},
		"network/connections.jsonl": {`"transport":"quic"`, `"transport":"tcp"`, `"quic-initial":"network/quic-initial.bin"`, `"h3-settings":"network/h3-settings.bin"`},
		"network/signals.jsonl": {`"id":"net.dns.resolver"`, `"id":"media.ice"`, `"id":"css.nojs-probes"`, `"id":"net.http3.quic"`,
			`"settings":{"complete":true,"frameType":"0x4"`, `"name":"SETTINGS_MAX_FIELD_SECTION_SIZE"`},
		// cssBits: the CSS probe loads decoded with the served catalog, the bits that rule R25 reads.
		// natMapping: the STUN and TURN requests classified, one verdict for UDP over IPv4.
		"derived/network.json": {`"ja4Quic":"q13`, `"cssBits":"css-probe-bits-v2"`, `"cssBits":{"algo":"css-probe-bits-v2"`, `"bits":"11`, `"catalog":"nunchi-css"`,
			`"natMapping":"nat-mapping-v1"`, `"natMapping":[{"algo":"nat-mapping-v1"`, `"family":"ipv4"`, `"transport":"udp"}]`},
		"network/quic-initial.bin": {"\x01\x00"}, // a ClientHello
		"network/h3-settings.bin":  {"\x00\x04"}, // the control stream's type and a SETTINGS frame
	} {
		for _, want := range wants {
			if !strings.Contains(string(files[path]), want) {
				t.Errorf("%s lacks %s:\n%.2000s", path, want, files[path])
			}
		}
	}
	// natMapping is the W4 formula over the bundle's own network/stun.jsonl, and its values are
	// those of the visit: gather asks each of the two listeners of the one probe IP from a socket
	// of its own, open at once, so each saw another mapped address, as a port-dependent NAT would
	// map.
	var derived struct {
		Values struct {
			NATMapping []stun.MappingVerdict `json:"natMapping"`
		} `json:"values"`
	}
	if err := json.Unmarshal(files["derived/network.json"], &derived); err != nil {
		t.Fatal(err)
	}
	natMapping := derived.Values.NATMapping
	if recomputed := stun.ClassifyMapping(stun.MappingsFromRecords(files["network/stun.jsonl"])); !reflect.DeepEqual(natMapping, recomputed) {
		t.Errorf("natMapping %+v, recomputed from network/stun.jsonl %+v", natMapping, recomputed)
	}
	wantMapping := []stun.MappingVerdict{{Algo: stun.MappingAlgo, Transport: "udp", Family: "ipv4", Behavior: stun.MappingAddressAndPortDependent,
		ServerIPs: 1, Servers: len(s.probes.stunConns), MappedAddresses: len(s.probes.stunConns)}}
	if !reflect.DeepEqual(natMapping, wantMapping) {
		t.Errorf("natMapping %+v, want %+v", natMapping, wantMapping)
	}
	// Both listeners of the STUN probe were reached.
	for _, c := range s.probes.stunConns {
		if !strings.Contains(string(files["network/stun.jsonl"]), `"server":"`+c.LocalAddr().String()+`"`) {
			t.Errorf("no request at the STUN listener %s", c.LocalAddr())
		}
	}
	// The connection to the probe host is not the session's: its server name holds the nonce.
	if label := strings.ReplaceAll(sess.Nonce, "_", "-"); strings.Contains(string(files["network/tls-clienthello.bin"]), label) || strings.Contains(string(files["network/tls.jsonl"]), label) {
		t.Error("the bundle holds the connection to the probe host")
	}

	a := b.call(b.udp, http.MethodGet, "/v1/report", nil)
	var report struct {
		Network map[string]struct {
			Status string         `json:"status"`
			Value  map[string]any `json:"value"`
		} `json:"network"`
	}
	if a.status != http.StatusOK || json.Unmarshal(a.body, &report) != nil {
		t.Fatalf("GET /v1/report = %d %s", a.status, a.body)
	}
	if v := report.Network["dns"]; v.Status != "ok" || v.Value["resolver"] != "127.0.0.1" {
		t.Errorf("the report's dns: %+v", v)
	}
	if v := report.Network["webrtc"]; v.Status != "ok" || v.Value["publicIp"] != "127.0.0.1" || v.Value["matchesHttpIp"] != true {
		t.Errorf("the report's webrtc: %+v", v)
	}
}

// Everything that the probes recorded goes with the session, whether its visitor deletes it or
// its time is over, and what a probe receives afterwards brings nothing back.
func TestProbeEvidenceGoesWithItsSession(t *testing.T) {
	for _, how := range []string{"deleted", "expired"} {
		t.Run(how, func(t *testing.T) {
			mr := miniredis.RunT(t)
			args := append(allProbes(), "-redis", "redis://"+mr.Addr()+"/0")
			if how == "expired" {
				args = append(args, "-retention", "4s")
			}
			s := startServer(t, nil, args...)
			b := s.browser()
			sess := b.session(b.tcp)
			plan := b.probeVisit(sess)
			conns, err := s.store.SessionConns(context.Background(), sess.SID)
			if err != nil {
				t.Fatal(err)
			}
			names, quic := []string{sess.SID, sess.Nonce}, 0
			for _, c := range conns {
				names = append(names, c.ID)
				if c.Transport == "quic" {
					quic++
				}
			}
			if quic != 1 {
				t.Fatalf("%d QUIC connections", quic)
			}
			left := func() []string { // what any key holds counts too
				return append(keysOf(mr, names...), holding(mr, sess.Nonce, strings.ReplaceAll(sess.Nonce, "_", "-"))...)
			}
			if len(left()) < 10 {
				t.Fatalf("the session has the keys %v", left())
			}
			b.call(b.tcp, http.MethodGet, "/v1/report", nil)
			if how == "deleted" {
				// With no payload sent, the nonce is still open: its evidence is in no bundle yet.
				if a := b.call(b.udp, http.MethodDelete, "/v1/report", nil); a.status != http.StatusOK {
					t.Fatalf("DELETE /v1/report = %d %s", a.status, a.body)
				}
			}
			eventually(t, "the session is gone", func() bool {
				_, ok, err := s.store.Session(context.Background(), sess.SID)
				return err == nil && !ok
			})
			if how == "expired" { // the sweep may still be at it
				eventually(t, "all of the session is gone", func() bool { return len(left()) == 0 })
			}
			// The connections too: that to the probe host was no other's.
			if keys := append(left(), keysOf(mr, "nunchi:conn:")...); len(keys) != 0 {
				t.Errorf("left of the session: %v", keys)
			}
			if _, ok, _ := s.svc.Manifest(context.Background(), sess.SID); ok {
				t.Error("the bundle is still there")
			}
			// The page is still open, and the gates of the probes remember its nonce for a moment.
			b.fireProbes(plan)
			time.Sleep(500 * time.Millisecond)
			if keys := left(); len(keys) != 0 {
				t.Errorf("the probes brought back: %v", keys)
			}
			if b.plan(b.tcp, b.session(b.tcp)).Probes == nil {
				t.Error("the next visit has no probes")
			}
		})
	}
}

// keysOf returns the keys of a store that name any of names. The counters of the rate limits are
// not evidence, and end with their windows.
func keysOf(mr *miniredis.Miniredis, names ...string) (out []string) {
	for _, k := range mr.Keys() {
		for _, name := range names {
			if strings.Contains(k, name) && !strings.HasPrefix(k, "nunchi:rl:") && !strings.HasPrefix(k, "nunchi:rb:") {
				out = append(out, k)
			}
		}
	}
	return out
}

// holding returns the keys of a store whose values hold any of texts.
func holding(mr *miniredis.Miniredis, texts ...string) (out []string) {
	for _, k := range mr.Keys() {
		var values []string
		switch mr.Type(k) {
		case "string":
			v, _ := mr.Get(k)
			values = []string{v}
		case "list":
			values, _ = mr.List(k)
		case "set":
			values, _ = mr.Members(k)
		case "hash":
			fields, _ := mr.HKeys(k)
			for _, f := range fields {
				values = append(values, f, mr.HGet(k, f))
			}
		}
		if slices.ContainsFunc(values, func(v string) bool {
			return slices.ContainsFunc(texts, func(text string) bool { return strings.Contains(v, text) })
		}) {
			out = append(out, k)
		}
	}
	return out
}

// A deletion while the probes of the session fire: whatever the order, nothing stays, also when
// the network is past its share and what its probes bring is refused.
func TestDeletionRacesProbes(t *testing.T) {
	over := ingest.DefaultRates()
	over.ObservationsPerPrefix = 1
	for name, rates := range map[string]*ingest.Rates{"stored": nil, "refused": &over} {
		t.Run(name, func(t *testing.T) { deletionRacesProbes(t, rates) })
	}
}

func deletionRacesProbes(t *testing.T, rates *ingest.Rates) {
	mr := miniredis.RunT(t)
	s := startServer(t, rates, append(allProbes(), "-redis", "redis://"+mr.Addr()+"/0")...)
	for i := range 20 {
		b := s.browser()
		sess := b.session(b.tcp)
		plan := b.plan(b.udp, sess)
		var wg sync.WaitGroup
		u, _ := url.Parse(plan.Probes.ResolverProbeURL)
		css := strings.TrimSuffix("/"+plan.Probes.CSSProbeStylesheetURL, "s.css")
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for n := range 20 {
					_, _ = s.resolve("udp", u.Hostname())
					_, _ = b.try(b.udp, http.MethodGet, css+"h/"+fmt.Sprint(n), nil)
				}
			}()
		}
		wg.Add(1)
		go func() { defer wg.Done(); _ = s.gather(plan.Probes.ICEServers) }()
		time.Sleep(time.Duration(i) * 4 * time.Millisecond)
		if a := b.call(b.tcp, http.MethodDelete, "/v1/report", nil); a.status != http.StatusOK {
			t.Fatalf("DELETE /v1/report = %d %s", a.status, a.body)
		}
		wg.Wait()
		time.Sleep(200 * time.Millisecond)
		if keys := keysOf(mr, sess.SID, sess.Nonce); len(keys) != 0 {
			t.Errorf("run %d left %v", i, keys)
		}
	}
}

// Every request over HTTP/3 goes through what a request over TCP does.
func TestHTTP3GoesThroughTheGates(t *testing.T) {
	t.Run("origins", func(t *testing.T) {
		s := startServer(t, nil, allProbes()...)
		b := s.browser()
		a := b.call(b.udp, http.MethodPost, "/session", nil, "Origin", "https://evil.example")
		if a.proto != "HTTP/3.0" || a.status != http.StatusForbidden || a.header.Get("Set-Cookie") != "" || a.header.Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("a session for a page of another site: %d %v", a.status, a.header)
		}
		a = b.call(b.udp, http.MethodPost, "/session", nil)
		if a.status != http.StatusOK || a.header.Get("Access-Control-Allow-Origin") != pageOrigin ||
			!strings.Contains(a.header.Get("Set-Cookie"), "HttpOnly") || !strings.Contains(a.header.Get("Set-Cookie"), "Secure") || a.header.Get("Alt-Svc") != "clear" {
			t.Errorf("a session: %d %v", a.status, a.header)
		}
		if a := b.call(b.udp, http.MethodDelete, "/v1/report", nil, "Origin", "https://evil.example"); a.status != http.StatusForbidden {
			t.Errorf("a deletion from another site: %d", a.status)
		}
		if a := b.call(b.udp, http.MethodPost, "/collect", nil, ingest.ReplayHeader, "1"); a.status != http.StatusForbidden {
			t.Errorf("a replayed payload: %d", a.status)
		}
		if a := b.call(b.udp, http.MethodGet, "/v1/stats", nil); a.status != http.StatusNotFound && a.status != http.StatusMethodNotAllowed {
			t.Errorf("an operator endpoint: %d", a.status)
		}
	})
	t.Run("requests", func(t *testing.T) {
		rates := ingest.DefaultRates()
		rates.RequestsPerPrefix = 4
		s := startServer(t, &rates, allProbes()...)
		b := s.browser()
		var codes []int
		for i := range 6 {
			client := b.tcp
			if i%2 == 1 {
				client = b.udp
			}
			codes = append(codes, b.call(client, http.MethodGet, "/v1/report", nil).status)
		}
		if fmt.Sprint(codes) != "[404 404 404 404 429 429]" {
			t.Errorf("a network of four requests a minute, over TCP and HTTP/3 in turn: %v", codes)
		}
	})
	t.Run("time", func(t *testing.T) {
		rates := ingest.DefaultRates()
		rates.TimePerPrefix = time.Nanosecond
		s := startServer(t, &rates, allProbes()...)
		b := s.browser()
		b.call(b.udp, http.MethodPost, "/session", nil)
		if a := b.call(b.udp, http.MethodPost, "/session", nil); a.status != http.StatusTooManyRequests {
			t.Errorf("a network that has spent its time: %d", a.status)
		}
	})
	t.Run("connections", func(t *testing.T) {
		rates := ingest.DefaultRates()
		rates.ConnsPerPrefix = 1
		s := startServer(t, &rates, allProbes()...)
		over := s.browser()
		over.call(over.tcp, http.MethodGet, "/healthz", nil) // the one connection
		if a, err := s.browser().try(s.browser().udp, http.MethodGet, "/healthz", nil); err == nil {
			t.Errorf("a second connection, over HTTP/3: %d", a.status)
		}
		over.tcp.CloseIdleConnections()
		eventually(t, "the place is free", func() bool {
			b := s.browser()
			a, err := b.try(b.udp, http.MethodGet, "/healthz", nil)
			return err == nil && a.status == http.StatusOK
		})
	})
	t.Run("captures", func(t *testing.T) {
		rates := ingest.DefaultRates()
		rates.CapturedPerPrefix = 1
		s := startServer(t, &rates, allProbes()...)
		b := s.browser()
		sess := b.session(b.udp)
		// The first flight and the settings are refused alike; the settings come a little later.
		var conns []store.ConnRecord
		eventually(t, "both captures are refused", func() bool {
			var err error
			conns, err = s.store.SessionConns(context.Background(), sess.SID)
			return err == nil && len(conns) == 1 && conns[0].Dropped == 2
		})
		if conns[0].Transport != "quic" || len(conns[0].Captures) != 0 {
			t.Errorf("connections %+v", conns)
		}
	})
	t.Run("addresses", func(t *testing.T) {
		list := filepath.Join(t.TempDir(), "asn.tsv")
		if err := os.WriteFile(list, []byte("127.0.0.0\t127.255.255.255\t64496\tZZ\tEXAMPLE-LOOPBACK\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		s := startServer(t, nil, append(allProbes(), "-ip-asn", list)...)
		b := s.browser()
		sess := b.session(b.udp)
		conns, err := s.store.SessionConns(context.Background(), sess.SID)
		if err != nil || len(conns) != 1 || len(conns[0].Observations) != 1 || conns[0].Observations[0].Kind != "ip-intel" ||
			!strings.Contains(string(conns[0].Observations[0].Data), "EXAMPLE-LOOPBACK") {
			t.Errorf("connections %+v, %v", conns, err)
		}
	})
}

// Nothing is on without its flags, and HTTP/3 is not offered.
func TestProbesAreOffByDefault(t *testing.T) {
	s := startServer(t, nil)
	b := s.browser()
	for _, a := range []answer{b.call(b.tcp, http.MethodPost, "/session", nil), b.call(b.tcp, http.MethodDelete, "/v1/report", nil)} {
		if a.header.Get("Alt-Svc") != "" {
			t.Errorf("Alt-Svc %q", a.header.Get("Alt-Svc"))
		}
	}
	plan := b.plan(b.tcp, b.session(b.tcp))
	if plan.Probes != nil {
		t.Errorf("probes %+v", plan.Probes)
	}
	for _, id := range plan.Collect {
		if id == "media.ice" {
			t.Error("a plan asks for media.ice without ICE servers")
		}
	}
	for _, path := range []string{"/cp/x/1/s.css", "/r.gif", "/", "/index.html"} {
		if a := b.call(b.tcp, http.MethodGet, path, nil); a.status != http.StatusNotFound && a.status != http.StatusMethodNotAllowed {
			t.Errorf("GET %s = %d", path, a.status)
		}
	}
	if s.probes.stunConns != nil || s.probes.dnsUDP != nil || s.probes.dnsTCP != nil || s.probes.h3Conn != nil {
		t.Error("a probe has a socket")
	}

	s = startServer(t, nil, "-h3-listen", "127.0.0.1:0", "-h3-public-port", "4443", "-listen-plain", "127.0.0.1:0")
	b = s.browser()
	if a := b.call(b.tcp, http.MethodPost, "/session", nil); a.header.Get("Alt-Svc") != `h3=":4443"; ma=600` {
		t.Errorf("Alt-Svc %q", a.header.Get("Alt-Svc"))
	}
	resp, err := http.Post("http://"+s.listeners.plain.Addr().String()+"/session", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.Header.Get("Alt-Svc") != "" {
		t.Error("the cleartext listener advertises HTTP/3")
	}
}

// The probe hosts serve the one resource of the resolver probe and nothing else, and their
// connections, whose server name holds a page nonce, carry no request for another host.
func TestProbeHosts(t *testing.T) {
	s := startServer(t, nil, append(allProbes(), "-site", writeFiles(t, demoFiles))...)
	b := s.browser()
	plan := b.plan(b.tcp, b.session(b.tcp))
	probe := plan.Probes.ResolverProbeURL
	u, err := url.Parse(probe)
	if err != nil {
		t.Fatal(err)
	}
	base := "https://" + u.Host
	for _, h2 := range []bool{true, false} {
		for name, c := range map[string]struct {
			url, host string
			status    int
		}{
			"the probe":                    {probe, "", http.StatusOK},
			"without its tag":              {base + "/r.gif", "", http.StatusNotFound},
			"the site":                     {base + "/", "", http.StatusNotFound},
			"the API":                      {base + "/v1/report", "", http.StatusNotFound},
			"another path":                 {base + "/healthz", "", http.StatusNotFound},
			"the API of the server's host": {base + "/healthz", "www.nunchi.test", http.StatusMisdirectedRequest},
		} {
			resp, err := s.fetch(c.url, c.host, h2)
			if err != nil {
				t.Errorf("%s: %v", name, err)
				continue
			}
			if resp.StatusCode != c.status || resp.Header.Get("Alt-Svc") != "" {
				t.Errorf("%s, HTTP/2 %v: %d, %v", name, h2, resp.StatusCode, resp.Header)
			}
		}
	}
	// On a connection of the server's own name, a browser may ask for the probe host (both names
	// are in the certificate): that is answered, and the connection goes on.
	req, _ := http.NewRequest(http.MethodGet, b.url(b.tcp, u.RequestURI()), nil)
	req.Host = u.Host
	resp, err := b.tcp.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Close || resp.Header.Get("Connection") != "" {
		t.Errorf("the probe on the server's connection: %d %v", resp.StatusCode, resp.Header)
	}
}

// The site is served on the API's origin, whose routes come first.
func TestSiteIsServed(t *testing.T) {
	s := startServer(t, nil, "-site", writeFiles(t, demoFiles), "-h3-listen", "127.0.0.1:0")
	b := s.browser()
	for _, client := range []*http.Client{b.tcp, b.udp} {
		for path, want := range map[string]struct {
			status int
			body   string
		}{
			"/":             {http.StatusOK, demoFiles["index.html"]},
			"/favicon.svg":  {http.StatusOK, demoFiles["favicon.svg"]},
			"/healthz":      {http.StatusOK, "ok\n"},
			"/missing":      {http.StatusNotFound, ""},
			"/.env":         {http.StatusNotFound, ""},
			"/session":      {http.StatusNotFound, ""},
			"/v1/nothing":   {http.StatusNotFound, ""},
			"/cp/nothing":   {http.StatusNotFound, ""},
			"/v1/report":    {http.StatusNotFound, "no-session"},
			"/%2e%2e/x.txt": {http.StatusNotFound, ""},
		} {
			a := b.call(client, http.MethodGet, path, nil)
			if a.status != want.status || !strings.Contains(string(a.body), want.body) {
				t.Errorf("GET %s = %d %s", path, a.status, a.body)
			}
		}
		for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
			if a := b.call(client, method, "/index.html", nil); a.status != http.StatusMethodNotAllowed && a.status != http.StatusNotFound {
				t.Errorf("%s /index.html = %d", method, a.status)
			}
		}
	}
	rates := ingest.DefaultRates()
	rates.RequestsPerPrefix = 2
	s = startServer(t, &rates, "-site", writeFiles(t, demoFiles))
	b = s.browser()
	var codes []int
	for range 3 {
		codes = append(codes, b.call(b.tcp, http.MethodGet, "/", nil).status)
	}
	if fmt.Sprint(codes) != "[200 200 429]" {
		t.Errorf("a network of two requests a minute: %v", codes)
	}
}

// A probe that ends, here since its socket is gone, ends the server, with an error that names it:
// reports without its evidence would look like browsers that did not answer.
func TestServerEndsWithAProbe(t *testing.T) {
	for name, end := range map[string]func(*probes){
		"stun":   func(p *probes) { p.stunConns[1].Close() },
		"dns":    func(p *probes) { p.dnsUDP.Close() },
		"http/3": func(p *probes) { p.h3Conn.Close() },
	} {
		f, err := parseServe(append([]string{"-listen", "127.0.0.1:0", "-data", t.TempDir(), "-syn-capture", "off"}, allProbes()...))
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() {
			done <- run(context.Background(), f, slog.New(slog.DiscardHandler), func(in *instance) { end(in.probes) })
		}()
		select {
		case err := <-done:
			if err == nil || !strings.Contains(err.Error(), name+": ") {
				t.Errorf("%s ended: the server ended with %v", name, err)
			}
		case <-time.After(20 * time.Second):
			t.Errorf("%s ended: the server goes on without it", name)
		}
	}
}

// A server that ends writes what the probes hold first.
func TestShutdownKeepsWhatTheProbesHold(t *testing.T) {
	mr := miniredis.RunT(t)
	s := startServer(t, nil, append(allProbes(), "-redis", "redis://"+mr.Addr()+"/0")...)
	b := s.browser()
	sess := b.session(b.tcp)
	plan := b.plan(b.tcp, sess)
	if err := s.gather(plan.Probes.ICEServers); err != nil {
		t.Fatal(err)
	}
	if err := s.stop(); err != nil {
		t.Fatal(err)
	}
	list, err := mr.List("nunchi:nonce:{" + sess.Nonce + "}:obs")
	if err != nil || len(list) < 6 { // for each listener a Binding, two Allocates and the authentication
		t.Errorf("%d records of the STUN probe, %v", len(list), err)
	}
}

// What cannot work stops the server at start, with a message that says which flag it is.
func TestProbeFlags(t *testing.T) {
	dir := t.TempDir()
	write := func(name, content string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	taken, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer taken.Close()
	dnsFlags := []string{"-dns-listen", "127.0.0.1:0", "-dns-zone", testZone, "-dns-a", "127.0.0.1"}
	site := writeFiles(t, map[string]string{"index.html": "x"})
	for name, c := range map[string]struct {
		args []string
		env  string
		want string
	}{
		"public without listen":     {args: []string{"-stun-public", "192.0.2.1:3478"}, want: "need -stun-listen"},
		"turn tcp without stun":     {args: []string{"-turn-tcp-listen", "127.0.0.1:0"}, want: "need -stun-listen"},
		"turn tls without a host":   {args: []string{"-stun-listen", "127.0.0.1:0", "-turn-tls-listen", "127.0.0.1:0"}, want: "-turn-tls-public has 0 addresses"},
		"turn tls host no port":     {args: []string{"-stun-listen", "127.0.0.1:0", "-turn-tls-listen", "127.0.0.1:0", "-turn-tls-public", "localhost"}, want: "-turn-tls-public"},
		"turn tcp on every address": {args: []string{"-stun-listen", "127.0.0.1:0", "-turn-tcp-listen", ":0"}, want: "-turn-tcp-public"},
		"turn tcp public mismatch":  {args: []string{"-stun-listen", "127.0.0.1:0", "-turn-tcp-listen", "127.0.0.1:0", "-turn-tcp-public", "192.0.2.1:1,192.0.2.1:2"}, want: "-turn-tcp-public has 2"},
		"turn tcp bad public":       {args: []string{"-stun-listen", "127.0.0.1:0", "-turn-tcp-listen", "127.0.0.1:0", "-turn-tcp-public", "turn.example:3478"}, want: "-turn-tcp-public"},
		"nine streams":              {args: []string{"-stun-listen", "127.0.0.1:0", "-turn-tcp-listen", strings.Repeat("127.0.0.1:0,", 9)}, want: "at most 8"},
		"every address":             {args: []string{"-stun-listen", "127.0.0.1:0,:0"}, want: "-stun-public"},
		"one public for two":        {args: []string{"-stun-listen", "127.0.0.1:0,127.0.0.1:0", "-stun-public", "192.0.2.1:3478"}, want: "-stun-public has 1 addresses, -stun-listen 2"},
		"public without a port":     {args: []string{"-stun-listen", "127.0.0.1:0", "-stun-public", "192.0.2.1"}, want: "-stun-public"},
		"public on every address":   {args: []string{"-stun-listen", "127.0.0.1:0", "-stun-public", "0.0.0.0:3478"}, want: "-stun-public"},
		"public twice":              {args: []string{"-stun-listen", "127.0.0.1:0,127.0.0.1:0", "-stun-public", "192.0.2.1:1,192.0.2.1:1"}, want: "twice"},
		"nine listeners":            {args: []string{"-stun-listen", strings.Repeat("127.0.0.1:0,", 9)}, want: "at most 8"},
		"stun port taken":           {args: []string{"-stun-listen", taken.LocalAddr().String()}, want: "-stun-listen"},
		"dns without a zone":        {args: []string{"-dns-listen", "127.0.0.1:0"}, want: "go together"},
		"a zone without dns":        {args: []string{"-dns-zone", testZone}, want: "go together"},
		"dns without addresses":     {args: dnsFlags[:4], want: "go together"},
		"addresses without dns":     {args: []string{"-dns-a", "192.0.2.1"}, want: "need -dns-listen"},
		"a bad zone":                {args: append(dnsFlags[:2:2], "-dns-zone", "a..b", "-dns-a", "127.0.0.1"), want: "zone"},
		"a long zone":               {args: append(dnsFlags[:2:2], "-dns-zone", strings.Repeat("abcdefgh.", 26)+"test", "-dns-a", "127.0.0.1"), want: "zone"},
		"a bad address":             {args: append(dnsFlags[:4:4], "-dns-a", "example.com"), want: "-dns-a"},
		"a bad record":              {args: append(dnsFlags[:6:6], "-dns-static", "www"), want: "-dns-static"},
		"dns port taken":            {args: append([]string{"-dns-listen", taken.LocalAddr().String()}, dnsFlags[2:]...), want: "-dns-listen"},
		"no such catalog":           {args: []string{"-css-catalog", filepath.Join(dir, "missing")}, want: "-css-catalog"},
		"a bad catalog":             {args: []string{"-css-catalog", write("catalog", "{}")}, want: "-css-catalog"},
		"a catalog twice":           {args: []string{"-css-catalog", testCatalog + "," + testCatalog}, want: "-css-catalog"},
		"h3 port without h3":        {args: []string{"-h3-public-port", "443"}, want: "-h3-public-port needs -h3-listen"},
		"h3 port out of range":      {args: []string{"-h3-listen", "127.0.0.1:0", "-h3-public-port", "65536"}, want: "-h3-public-port"},
		"h3 port taken":             {args: []string{"-h3-listen", taken.LocalAddr().String()}, want: "-h3-listen"},
		"a short secret":            {args: []string{"-probe-secret-file", write("short", "abc")}, want: "32 characters"},
		"a short secret in the env": {env: "abc", want: "32 characters"},
		"two secrets":               {args: []string{"-probe-secret-file", write("long", strings.Repeat("s", 32))}, env: strings.Repeat("e", 32), want: "not both"},
		"no such secret":            {args: []string{"-probe-secret-file", filepath.Join(dir, "missing")}, want: "-probe-secret-file"},
		"a site without origins":    {args: []string{"-site", site, "-allowed-origins", ""}, want: "-allowed-origins"},
		"no such site":              {args: []string{"-site", filepath.Join(dir, "missing"), "-allowed-origins", pageOrigin}, want: "-site"},
		"replay with public stun":   {args: []string{"-replay", "-stun-listen", "0.0.0.0:0", "-stun-public", "192.0.2.1:3478"}, want: "loopback"},
		"replay with public dns":    {args: append([]string{"-replay", "-dns-listen", "0.0.0.0:0"}, dnsFlags[2:]...), want: "loopback"},
		"replay with public h3":     {args: []string{"-replay", "-h3-listen", "0.0.0.0:0"}, want: "loopback"},
	} {
		t.Setenv(probeSecretEnv, c.env)
		f, err := parseServe(append([]string{"-listen", "127.0.0.1:0", "-data", filepath.Join(dir, "data"), "-syn-capture", "off"}, c.args...))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		err = run(ctx, f, slog.New(slog.DiscardHandler), func(*instance) { cancel() })
		cancel()
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v, want %q", name, err, c.want)
		}
	}
	t.Setenv(probeSecretEnv, "") // whichever case came last
	// A certificate that does not cover the probe hosts: no page could load the probe.
	cert, key := writeCertificate(t, dir, "www.nunchi.test")
	f, _ := parseServe(append([]string{"-listen", "127.0.0.1:0", "-data", filepath.Join(dir, "data"), "-tls-cert", cert, "-tls-key", key}, dnsFlags...))
	if err := run(context.Background(), f, slog.New(slog.DiscardHandler), nil); err == nil || !strings.Contains(err.Error(), "*.r."+testZone) {
		t.Errorf("a certificate without the probe hosts: %v", err)
	}
	// The secret is taken from its file or the environment, and drawn without either.
	t.Setenv(probeSecretEnv, " "+strings.Repeat("e", 32)+"\n")
	if s, err := probeSecret(""); err != nil || string(s) != strings.Repeat("e", 32) {
		t.Errorf("the secret of the environment: %q, %v", s, err)
	}
	t.Setenv(probeSecretEnv, "")
	if s, err := probeSecret(write("secret", strings.Repeat("f", 32)+"\n")); err != nil || string(s) != strings.Repeat("f", 32) {
		t.Errorf("the secret of a file: %q, %v", s, err)
	}
	a, err := probeSecret("")
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := probeSecret(""); len(a) != 32 || bytes.Equal(a, b) {
		t.Error("a drawn secret is not drawn")
	}
}

// No secret of the probes is in what the server logs.
func TestLogsHoldNoSecrets(t *testing.T) {
	secret := strings.Repeat("top-secret-", 4)
	t.Setenv(probeSecretEnv, secret)
	s := startServer(t, nil, allProbes()...)
	b := s.browser()
	sess := b.session(b.tcp)
	plan := b.probeVisit(sess)
	b.collect(b.udp, sess)
	logs := s.logs.String()
	for name, v := range map[string]string{"the secret": secret, "a nonce": sess.Nonce, "a credential": plan.Probes.ICEServers[1].Credential} {
		if strings.Contains(logs, v) {
			t.Errorf("the log holds %s", name)
		}
	}
}

// writeCertificate writes a certificate for a host and returns its files.
func writeCertificate(t *testing.T, dir, host string) (cert, key string) {
	t.Helper()
	c, err := front.SelfSigned([]string{host})
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(c.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	for name, block := range map[string]*pem.Block{
		"cert.pem": {Type: "CERTIFICATE", Bytes: c.Certificate[0]}, "key.pem": {Type: "PRIVATE KEY", Bytes: der},
	} {
		if err := os.WriteFile(filepath.Join(dir, name), pem.EncodeToMemory(block), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return filepath.Join(dir, "cert.pem"), filepath.Join(dir, "key.pem")
}

// With catalog versions 1 and 2 loaded, plans carry version 2, the newest, and a page that a
// version 1 plan embedded still gets its stylesheet.
func TestPlansCarryTheNewestCatalog(t *testing.T) {
	v2 := filepath.Join(filepath.Dir(testCatalog), "nunchi-css.v2.json")
	s := startServer(t, nil, "-css-catalog", testCatalog+","+v2)
	b := s.browser()
	plan := b.plan(b.tcp, b.session(b.tcp))
	if plan.Probes == nil {
		t.Fatal("the plan has no probes")
	}
	css := "/" + plan.Probes.CSSProbeStylesheetURL
	if !strings.HasSuffix(css, "/2/s.css") {
		t.Fatalf("the plan's stylesheet is %s", css)
	}
	// Bit 209 is the last of the layout unit, which version 1 does not have.
	if a := b.call(b.tcp, http.MethodGet, css, nil); a.status != http.StatusOK || !strings.Contains(string(a.body), "h/209") {
		t.Errorf("version 2: %d, layout unit in it %v", a.status, strings.Contains(string(a.body), "h/209"))
	}
	v1 := strings.TrimSuffix(css, "2/s.css") + "1/s.css"
	if a := b.call(b.tcp, http.MethodGet, v1, nil); a.status != http.StatusOK || strings.Contains(string(a.body), "h/209") || !strings.Contains(string(a.body), "h/206") {
		t.Errorf("version 1: %d, layout unit in it %v", a.status, strings.Contains(string(a.body), "h/209"))
	}
}
