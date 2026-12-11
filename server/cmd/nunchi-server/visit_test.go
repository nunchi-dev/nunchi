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
	"strings"
	"sync/atomic"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/alicebob/miniredis/v2/server"
	"github.com/quic-go/quic-go/http3"
)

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
// of any age, and the sweep deletes the visits that are over: that is what gives it memory again.
func TestDeletionsInAFullStore(t *testing.T) {
	mr := miniredis.RunT(t)
	full := fullRedis(mr)
	s := startServer(t, nil, append(allProbes(), "-redis", "redis://"+mr.Addr()+"/0", "-retention", "4s")...)
	start := func() (b *browser, names []string) {
		t.Helper()
		b = s.browser()
		sess := b.session(b.tcp)
		b.plan(b.tcp, sess)
		b.collect(b.tcp, sess)
		return b, []string{sess.SID, sess.Nonce}
	}
	contributor, theirs := start()
	if a := contributor.call(contributor.tcp, http.MethodPut, "/v1/report/contribution", []byte(`{"contribute":true}`)); a.status != http.StatusOK {
		t.Fatalf("opt-in = %d %s", a.status, a.body)
	}
	later, others := start()
	if a := later.call(later.tcp, http.MethodPut, "/v1/report/contribution", []byte(`{"contribute":true}`)); a.status != http.StatusOK {
		t.Fatalf("opt-in = %d %s", a.status, a.body)
	}
	_, over := start()
	full.Store(true)
	newcomer := s.browser()
	if a := newcomer.call(newcomer.tcp, http.MethodPost, "/session", nil); a.status != http.StatusInternalServerError {
		t.Errorf("a new visit in a full store = %d", a.status)
	}
	eventually(t, "the visit that is over is gone", func() bool { return len(keysOf(mr, over...)) == 0 })
	if len(keysOf(mr, theirs...)) == 0 || len(keysOf(mr, others...)) == 0 {
		t.Fatal("what was contributed is gone")
	}
	if a := contributor.call(contributor.tcp, http.MethodDelete, "/v1/report", nil); a.status != http.StatusOK {
		t.Errorf("a deletion = %d %s", a.status, a.body)
	}
	later.tcp.CloseIdleConnections() // the page was left
	if a := later.call(later.tcp, http.MethodDelete, "/v1/report", nil); a.status != http.StatusOK {
		t.Errorf("a deletion on a new connection = %d %s", a.status, a.body)
	}
	for _, names := range [][]string{theirs, others} {
		if left := keysOf(mr, names...); len(left) != 0 {
			t.Errorf("left %v", left)
		}
	}
	full.Store(false)
	if a := newcomer.call(newcomer.tcp, http.MethodPost, "/session", nil); a.status != http.StatusOK {
		t.Errorf("a visit later = %d %s", a.status, a.body)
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
		if got, err := parseOrigins(list); err != nil || !slices.Equal(got, want) {
			t.Errorf("%q: %v, %v", list, got, err)
		}
	}
	for _, list := range []string{
		"https://demo.example/", "https://demo.example/page", "https://demo.example?x", "https://demo.example#x", "https://user@demo.example",
		"demo.example", "localhost:8443", "//demo.example", "https://", "*", "null", "https://a.example https://b.example",
		"https://Demo.example", "HTTPS://demo.example", "https://demo.example:443", "http://demo.example:80", "https://demo.example:", "https://bücher.example",
		"https://a.example,https://b.example/",
	} {
		if got, err := parseOrigins(list); err == nil {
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
