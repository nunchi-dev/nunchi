package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/alicebob/miniredis/v2/server"
	"github.com/miekg/dns"
	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// What a session is counted to hold, when its visitor opts in, is no less than what Redis takes
// for it: the bytes of its keys and values, and some for each.
func TestWhatAVisitTakesIsCounted(t *testing.T) {
	mr := miniredis.RunT(t)
	s := startServer(t, nil, append(allProbes(), "-redis", "redis://"+mr.Addr()+"/0")...)
	b := s.browser()
	takes := func() (n, keys int) {
		const each, item = 120, 16 // of a key, with its expiry, and of a value in a list, set or hash
		for _, k := range mr.Keys() {
			if strings.HasPrefix(k, "nunchi:r") || strings.HasPrefix(k, "nunchi:feed") { // limits, reseals, retentions: not a session's
				continue
			}
			keys++
			n += each + len(k)
			switch mr.Type(k) {
			case "string":
				v, _ := mr.Get(k)
				n += len(v)
			case "list":
				values, _ := mr.List(k)
				for _, v := range values {
					n += item + len(v)
				}
			case "set":
				values, _ := mr.Members(k)
				for _, v := range values {
					n += 4*item + len(v)
				}
			case "hash":
				fields, _ := mr.HKeys(k)
				for _, f := range fields {
					n += 4*item + len(f) + len(mr.HGet(k, f))
				}
			}
		}
		return n, keys
	}
	counted := func() int {
		for _, k := range mr.Keys() {
			if strings.HasPrefix(k, "nunchi:rb:kept-prefix:") {
				v, _ := mr.Get(k)
				n, _ := strconv.Atoi(v)
				return n
			}
		}
		return 0
	}
	check := func(what string) {
		t.Helper()
		n, keys := takes()
		t.Logf("%s: %d keys of about %d bytes, counted as %d", what, keys, n, counted())
		if c := counted(); c < n {
			t.Errorf("%s: %d bytes are counted, and about %d taken", what, c, n)
		}
	}
	sess := b.session(b.tcp)
	if a := b.call(b.tcp, http.MethodPut, "/v1/report/contribution", []byte(`{"contribute":true}`)); a.status != http.StatusOK {
		t.Fatalf("opt-in = %d %s", a.status, a.body)
	}
	check("a visit that has only begun")
	for range 10 {
		b.call(b.tcp, http.MethodPost, "/session", nil)
	}
	check("with more page nonces")
	b.probeVisit(sess)
	check("with its probes, and over HTTP/3")
	var signals []map[string]any
	for _, m := range contract.Signals {
		signals = append(signals, map[string]any{"id": m.ID, "v": m.Version, "ctx": "window", "ok": true, "err": nil, "ms": 1, "raw": map[string]any{"x": strings.Repeat("x", 100)}})
	}
	if a := b.call(b.udp, http.MethodPost, "/collect", example(t, "collect-payload.example.json", map[string]any{
		"sid": sess.SID, "nonce": sess.Nonce, "mode": "full", "planId": nil, "blobs": nil, "signals": signals,
	})); a.status != http.StatusOK {
		t.Fatalf("POST /collect = %d %s", a.status, a.body)
	}
	check("with a payload of every signal")
	for range 5 {
		b.tcp.CloseIdleConnections()
		b.call(b.tcp, http.MethodPost, "/session", nil)
	}
	check("with more connections")
}

// A visit whose network has spent its captures says so in its report.
func TestReportWithoutCaptures(t *testing.T) {
	rates := ingest.DefaultRates()
	rates.CapturedPerPrefix = 1
	s := startServer(t, &rates)
	b := s.browser()
	b.session(b.tcp)
	status, detail := b.reportOf(b.tcp)
	for _, name := range []string{"tls", "http2", "tcp"} {
		if status[name] != "missing" || !strings.Contains(detail[name], "capture budget was spent") {
			t.Errorf("%s: %s, %s", name, status[name], detail[name])
		}
	}
}

// connectionOver returns the id of the connection that requests of a client come on.
func (b *browser) connectionOver(client *http.Client) string {
	b.t.Helper()
	a := b.call(client, http.MethodGet, "/conn", nil)
	var d struct {
		ConnID string `json:"connId"`
	}
	if a.status != http.StatusOK || json.Unmarshal(a.body, &d) != nil || d.ConnID == "" {
		b.t.Fatalf("GET /conn = %d %s", a.status, a.body)
	}
	return d.ConnID
}

// reportOf returns the status and the detail of the values of the report's network layer.
func (b *browser) reportOf(client *http.Client) (status, detail map[string]string) {
	b.t.Helper()
	a := b.call(client, http.MethodGet, "/v1/report", nil)
	var report struct {
		Network map[string]struct{ Status, Detail string }
	}
	if a.status != http.StatusOK || json.Unmarshal(a.body, &report) != nil {
		b.t.Fatalf("GET /v1/report = %d %s", a.status, a.body)
	}
	status, detail = map[string]string{}, map[string]string{}
	for name, v := range report.Network {
		status[name], detail[name] = v.Status, v.Detail
	}
	return status, detail
}

// Every visit gets the evidence of a connection over TCP, whatever its browser remembers of the
// server: HTTP/3 is offered to a session that has one, and one that has none is sent back to TCP.
func TestEveryVisitHasAConnectionOverTCP(t *testing.T) {
	s := startServer(t, nil, append(allProbes(), "-site", writeFiles(t, demoFiles), "-allowed-origins", pageOrigin, "-h3-public-port", "4443")...)
	const offer = `h3=":4443"; ma=600`
	altSvc := func(what string, a answer, want string) {
		t.Helper()
		if got := a.header.Get("Alt-Svc"); got != want || a.status >= 500 {
			t.Errorf("%s = %d, Alt-Svc %q, want %q", what, a.status, got, want)
		}
	}

	t.Run("a first visit", func(t *testing.T) {
		s := *s
		s.t = t
		b := s.browser()
		// Before the session there is no word of HTTP/3, or the browser would start it there.
		for _, path := range []string{"/", "/assets/index-Abc123.js", "/missing", "/healthz", "/v1/report", "/conn"} {
			altSvc("GET "+path, b.call(b.tcp, http.MethodGet, path, nil), "")
		}
		a := b.call(b.tcp, http.MethodPost, "/session", nil)
		altSvc("POST /session", a, offer)
		sess := b.session(b.tcp)
		plan := b.plan(b.udp, sess)
		altSvc("GET /cp/", b.call(b.tcp, http.MethodGet, "/"+plan.Probes.CSSProbeStylesheetURL, nil), "")
		altSvc("GET / over HTTP/3", b.call(b.udp, http.MethodGet, "/", nil), "")
		was := b.connectionOver(b.udp)
		altSvc("a report over HTTP/3", b.call(b.udp, http.MethodGet, "/v1/report", nil), offer)
		b.collect(b.udp, sess)
		if is := b.connectionOver(b.udp); is != was {
			t.Errorf("the connection %s over HTTP/3 went on as %s", was, is)
		}
		status, detail := b.reportOf(b.udp)
		if status["tls"] != "ok" || status["http2"] != "ok" {
			t.Errorf("the report: %v %v", status, detail)
		}
		a = b.call(b.udp, http.MethodDelete, "/v1/report", nil)
		if a.status != http.StatusOK {
			t.Errorf("DELETE /v1/report = %d", a.status)
		}
		altSvc("a deletion", a, "clear")
	})

	// The browser has a session of before in mind, or none, and uses HTTP/3 from the start.
	t.Run("one that begins over HTTP/3", func(t *testing.T) {
		s := *s
		s.t = t
		b := s.browser()
		was := b.connectionOver(b.udp)
		a := b.call(b.udp, http.MethodPost, "/session", nil)
		altSvc("POST /session over HTTP/3", a, "clear")
		if a.status != http.StatusOK || a.proto != "HTTP/3.0" {
			t.Errorf("POST /session over HTTP/3 = %d %s over %s", a.status, a.body, a.proto)
		}
		if is := b.connectionOver(b.udp); is == was {
			t.Error("the connection over HTTP/3 goes on")
		}
		// What the page asks next comes over TCP, whatever it is.
		if status, detail := b.reportOf(b.tcp); status["tls"] != "ok" || status["http2"] != "ok" {
			t.Errorf("the report: %v %v", status, detail)
		}
		altSvc("the report over TCP", b.call(b.tcp, http.MethodGet, "/v1/report", nil), offer)
		was = b.connectionOver(b.udp)
		altSvc("the report over HTTP/3", b.call(b.udp, http.MethodGet, "/v1/report", nil), offer)
		if is := b.connectionOver(b.udp); is != was {
			t.Error("the connection over HTTP/3 does not go on")
		}
	})

	// A client that keeps to HTTP/3 gets its answers, and a report that says why it lacks the rest.
	t.Run("one over HTTP/3 alone", func(t *testing.T) {
		s := *s
		s.t = t
		b := s.browser()
		sess := b.session(b.udp)
		b.plan(b.udp, sess)
		b.collect(b.udp, sess)
		status, detail := b.reportOf(b.udp)
		for _, name := range []string{"tls", "http2", "tcp"} {
			if status[name] != "missing" || !strings.Contains(detail[name], "HTTP/3") {
				t.Errorf("%s: %s, %s", name, status[name], detail[name])
			}
		}
		altSvc("a deletion", b.call(b.udp, http.MethodDelete, "/v1/report", nil), "clear")
	})
}

// fullRedis has a Redis refuse what takes memory once full is set, as one does that has none left
// and may evict nothing.
func fullRedis(mr *miniredis.Miniredis) (full *atomic.Bool) {
	full = new(atomic.Bool)
	takes := []string{"SET", "SETNX", "SADD", "RPUSH", "HSET", "INCR", "INCRBY"}
	mr.Server().SetPreHook(func(c *server.Peer, cmd string, args ...string) bool {
		if !full.Load() {
			return false
		}
		takesMemory := slices.Contains(takes, strings.ToUpper(cmd))
		if strings.ToUpper(cmd) == "EVALSHA" { // the script comes again, with EVAL
			c.WriteError("NOSCRIPT No matching script. Please use EVAL.")
			return true
		}
		if strings.ToUpper(cmd) == "EVAL" {
			takesMemory = slices.ContainsFunc(takes, func(name string) bool { return strings.Contains(args[0], "'"+name+"'") })
		}
		if takesMemory {
			c.WriteError("OOM command not allowed when used memory > 'maxmemory'.")
		}
		return takesMemory
	})
	return full
}

// When Redis has no memory left, visitors can still delete what it keeps of them, on a connection
// of any age and over HTTP/3 too, and the sweep deletes the visits that are over: that is what gives
// it memory again. A server starts beside it, and does all the same. What Redis refuses then is
// made up for: the bundle feed's word of the deletions.
func TestDeletionsInAFullStore(t *testing.T) {
	ctx := context.Background()
	mr := miniredis.RunT(t)
	full := fullRedis(mr)
	redis := "redis://" + mr.Addr() + "/0"
	s := startServer(t, nil, append(allProbes(), "-redis", redis, "-retention", "4s")...)
	start := func() (b *browser, names []string) {
		t.Helper()
		b = s.browser()
		sess := b.session(b.tcp)
		b.plan(b.tcp, sess)
		b.collect(b.tcp, sess)
		return b, []string{sess.SID, sess.Nonce}
	}
	const visits = 4
	var contributors [visits]*browser
	var kept [visits][]string
	var gone []string // sessions
	for i := range visits {
		contributors[i], kept[i] = start()
		gone = append(gone, kept[i][0])
		if a := contributors[i].call(contributors[i].tcp, http.MethodPut, "/v1/report/contribution", []byte(`{"contribute":true}`)); a.status != http.StatusOK {
			t.Fatalf("opt-in = %d %s", a.status, a.body)
		}
	}
	_, over := start()
	gone = append(gone, over[0])
	// What is left of a visit whose deletion is not told to the feed yet is its mark, and what the
	// visitor's cookies reach it by.
	left := func(names []string) []string {
		return slices.DeleteFunc(keysOf(mr, names...), func(k string) bool {
			return strings.HasSuffix(k, ":deleting") || strings.HasSuffix(k, ":tokens") || strings.HasSuffix(k, ":visitors")
		})
	}
	full.Store(true)
	newcomer := s.browser()
	if a := newcomer.call(newcomer.tcp, http.MethodPost, "/session", nil); a.status != http.StatusInternalServerError {
		t.Errorf("a new visit in a full store = %d", a.status)
	}
	eventually(t, "the visit that is over is gone", func() bool { return len(left(over)) == 0 })
	for i, names := range kept {
		if len(left(names)) == 0 {
			t.Fatalf("what was contributed by visit %d is gone", i)
		}
	}
	another := startServer(t, nil, "-redis", redis, "-retention", "4s")
	if _, err := another.svc.CollectBlobs(ctx); err != nil {
		t.Errorf("collect the blobs: %v", err)
	}
	if items, _, err := another.store.Feed(ctx, "", 100); err != nil || len(items) == 0 {
		t.Errorf("the feed has %d items, %v", len(items), err)
	}
	for i, b := range contributors {
		client, what := b.tcp, "on its connection"
		switch i {
		case 1:
			client.CloseIdleConnections() // the page was left
			what = "on a new connection"
		case 2:
			client, what = b.udp, "over HTTP/3"
		case 3:
			visitor := another.browser()
			visitor.tcp.Jar = client.Jar
			b, client, what = visitor, visitor.tcp, "at a server that started later"
		}
		if a := b.call(client, http.MethodDelete, "/v1/report", nil); a.status != http.StatusOK {
			t.Errorf("a deletion %s = %d %s", what, a.status, a.body)
		}
		if keys := left(kept[i]); len(keys) != 0 {
			t.Errorf("a deletion %s left %v", what, keys)
		}
	}
	full.Store(false)
	eventually(t, "the feed has the deletions", func() bool {
		items, _, err := s.store.Feed(ctx, "", 1000)
		if err != nil {
			t.Fatal(err)
		}
		return !slices.ContainsFunc(gone, func(sid string) bool {
			return !slices.ContainsFunc(items, func(it store.FeedItem) bool { return it.SID == sid && it.Type == store.FeedDeleted })
		}) && len(keysOf(mr, gone...)) == 0
	})
	if a := newcomer.call(newcomer.tcp, http.MethodPost, "/session", nil); a.status != http.StatusOK {
		t.Errorf("a visit later = %d %s", a.status, a.body)
	}
}

// A connection over HTTP/3 of which a store without memory took no record ends with the first answer
// that binds connections, so that the visit has one that is recorded once there is memory again.
//
// The server sends GOAWAY after that answer, so a request that the client opens before GOAWAY
// arrives still goes over the old connection and is answered there (RFC 9114, section 5.2). The
// visit therefore asks until the client has moved to a new connection.
func TestConnectionWithoutARecordEnds(t *testing.T) {
	mr := miniredis.RunT(t)
	full := fullRedis(mr)
	s := startServer(t, nil, append(allProbes(), "-redis", "redis://"+mr.Addr()+"/0")...)
	b := s.browser()
	sess := b.session(b.tcp)
	full.Store(true)
	if a := b.call(b.udp, http.MethodGet, "/healthz", nil); a.status != http.StatusOK || a.proto != "HTTP/3.0" {
		t.Fatalf("GET /healthz = %d over %s", a.status, a.proto)
	}
	full.Store(false)
	recorded := func() ([]store.ConnRecord, bool) {
		conns, err := s.store.SessionConns(context.Background(), sess.SID)
		if err != nil {
			t.Fatal(err)
		}
		return conns, slices.ContainsFunc(conns, func(c store.ConnRecord) bool {
			return c.Transport == "quic" && slices.ContainsFunc(c.Captures, func(cp store.Capture) bool { return cp.Kind == store.CaptureQUICInitial })
		})
	}
	// At most 20 requests, below the server's 30 resumptions of a session a minute, further and
	// further apart up to a second: some 14 s in all for GOAWAY to arrive.
	const requests = 20
	wait := 10 * time.Millisecond
	for i := 1; ; i++ {
		if a := b.call(b.udp, http.MethodPost, "/session", nil); a.status != http.StatusOK {
			conns, _ := recorded()
			t.Fatalf("request %d: POST /session = %d %s; the session has the connections %+v", i, a.status, a.body, conns)
		}
		conns, ok := recorded()
		if ok {
			break
		}
		if i == requests {
			t.Fatalf("after %d requests the session has the connections %+v", i, conns)
		}
		time.Sleep(wait)
		wait = min(2*wait, time.Second)
	}
}

// The list of origins is compared with what browsers send. A value that no browser sends would
// leave a site whose visitors can neither delete nor choose, without a word.
func TestOrigins(t *testing.T) {
	for list, want := range map[string][]string{
		"":                     nil,
		"https://demo.example": {"https://demo.example"},
		" https://a.example , https://b.example:8443,": {"https://a.example", "https://b.example:8443"},
		"http://localhost:5173":                        {"http://localhost:5173"},
		"https://[2001:db8::1]:8443":                   {"https://[2001:db8::1]:8443"},
		"https://xn--bcher-kva.example":                {"https://xn--bcher-kva.example"},
		"chrome-extension://abcdefghijklmnop":          {"chrome-extension://abcdefghijklmnop"},
	} {
		if got, err := parseOrigins("-allowed-origins", list); err != nil || !slices.Equal(got, want) {
			t.Errorf("%q: %v, %v", list, got, err)
		}
	}
	for _, list := range []string{
		"https://demo.example/", "https://demo.example/page", "https://demo.example?x", "https://demo.example#x", "https://user@demo.example",
		"demo.example", "localhost:8443", "//demo.example", "https://", "*", "null", "https://a.example https://b.example",
		"https://Demo.example", "HTTPS://demo.example", "https://demo.example:443", "http://demo.example:80", "https://demo.example:", "https://bücher.example",
		"https://a.example,https://b.example/",
	} {
		if got, err := parseOrigins("-allowed-origins", list); err == nil {
			t.Errorf("%q: %q", list, got)
		}
	}
	// It stops the server at start, with and without a site.
	for _, args := range [][]string{{}, {"-site", writeFiles(t, demoFiles)}} {
		f, err := parseServe(append([]string{"-listen", "127.0.0.1:0", "-data", filepath.Join(t.TempDir(), "data"), "-syn-capture", "off", "-allowed-origins", "https://demo.example/"}, args...))
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithCancel(context.Background())
		err = run(ctx, f, slog.New(slog.DiscardHandler), func(*instance) { cancel() })
		cancel()
		if err == nil || !strings.Contains(err.Error(), `"https://demo.example"`) {
			t.Errorf("%v: %v", args, err)
		}
	}
}

// The probe's zone has the aliases that it is given, and the server does not start with one that it
// cannot have.
func TestAliasesOfTheProbeZone(t *testing.T) {
	s := startServer(t, nil, append(allProbes(), "-dns-cname", "_acme-challenge.r=_acme-challenge.alias.example", "-dns-cname", "", "-dns-cname", "x=y.example")...)
	m := new(dns.Msg)
	m.SetQuestion("_acme-challenge.r."+testZone+".", dns.TypeTXT)
	r, _, err := (&dns.Client{Net: "tcp"}).Exchange(m, s.probes.dnsTCP.Addr().String())
	if err != nil || len(r.Answer) != 1 || !strings.HasSuffix(r.Answer[0].String(), "CNAME\t_acme-challenge.alias.example.") {
		t.Errorf("%v %v", r, err)
	}
	for _, c := range []struct {
		flag, problem string
	}{
		{"-dns-cname=@=x.example", "cannot be an alias"}, {"-dns-cname=x=y." + testZone, "outside the zone"},
		{"-dns-cname=x", "no name=target"}, {"-dns-cname==x.example", "no name=target"},
	} {
		f, err := parseServe(append(allProbes(), "-listen", "127.0.0.1:0", "-data", t.TempDir(), "-syn-capture", "off", c.flag))
		if err == nil {
			ctx, cancel := context.WithCancel(context.Background())
			err = run(ctx, f, slog.New(slog.DiscardHandler), func(*instance) { cancel() })
			cancel()
		}
		if err == nil || !strings.Contains(err.Error(), c.problem) {
			t.Errorf("%s: %v", c.flag, err)
		}
	}
	if _, err := parseServe([]string{"-dns-cname=x=y.example", "-dns-cname=x=z.example"}); err == nil {
		t.Error("a name has two targets")
	}
	f, err := parseServe([]string{"-dns-cname=x=y.example"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.probes.settings(); err == nil {
		t.Error("an alias without a zone")
	}
}

// Nothing of a connection to a probe host is recorded, over TCP or QUIC: its server name holds the
// nonce of a visit that could not delete it.
func TestConnectionsToProbeHostsAreNotRecorded(t *testing.T) {
	mr := miniredis.RunT(t)
	s := startServer(t, nil, append(allProbes(), "-redis", "redis://"+mr.Addr()+"/0")...)
	b := s.browser()
	sess := b.session(b.tcp)
	plan := b.plan(b.tcp, sess)
	conns := func() []string { return keysOf(mr, "nunchi:conn:") }
	before := conns()
	for _, h2 := range []bool{true, false} {
		resp, err := s.fetch(plan.Probes.ResolverProbeURL, "", h2)
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("the probe, HTTP/2 %v: %v, %v", h2, resp, err)
		}
	}
	// Over QUIC, which no browser uses there: the probe's answers do not offer it.
	u, err := url.Parse(plan.Probes.ResolverProbeURL)
	if err != nil {
		t.Fatal(err)
	}
	tr := &http3.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, ServerName: u.Hostname()}}
	defer tr.Close()
	req, _ := http.NewRequest(http.MethodGet, "https://"+s.probes.h3Conn.LocalAddr().String()+u.RequestURI(), nil)
	req.Host = u.Host
	if resp, err := tr.RoundTrip(req); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("the probe over HTTP/3: %v, %v", resp, err)
	}
	if after := conns(); !slices.Equal(before, after) {
		t.Errorf("the connections recorded were %v, and are %v", before, after)
	}
	if names := holding(mr, ".r."+testZone); slices.ContainsFunc(names, func(k string) bool { return strings.Contains(k, "conn:") }) {
		t.Errorf("the name of the probe host is in %v", names)
	}
	// What the probe saw is evidence all the same.
	if n := s.observed(sess.SID); n["dns/fetch"] != 3 {
		t.Errorf("observed %v", n)
	}
}
