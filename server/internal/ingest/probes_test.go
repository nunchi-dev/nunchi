package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

func testICEServers(nonce string, expires time.Time) ([]contract.ICEServer, error) {
	return []contract.ICEServer{
		{URLs: []string{"stun:203.0.113.1:3478"}},
		{URLs: []string{"turn:203.0.113.1:3478?transport=udp"}, Username: fmt.Sprintf("%d:%s", expires.Unix(), nonce), Credential: "secret"},
	}, nil
}

var testProbes = Probes{
	ICEServers: testICEServers,
	ResolverURL: func(nonce string) (string, bool) {
		return "https://" + nonce[2:] + "-tag.r.probe.test/r.gif?t=tag", true
	},
	Stylesheet: func(nonce string) string { return "cp/" + nonce + "-tag/1/s.css" },
}

// A plan carries the parameters of the probes that the server runs, and no others: the resolver
// and the CSS probes once, with the full plan of a session's first run, and the ICE servers
// whenever it asks for media.ice. h.plan checks each plan against its schema.
func TestPlansCarryProbeParameters(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Probes = testProbes })
	h.openConn(0x0a0a)
	sess := h.session()
	first := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	if first.Mode != "full" || !slices.Contains(first.Collect, signalICE) || first.Probes == nil || len(first.Probes.ICEServers) != 2 {
		t.Fatalf("the first plan %+v, probes %+v", first, first.Probes)
	}
	turn := first.Probes.ICEServers[1]
	if want := fmt.Sprintf("%d:%s", h.now.Add(store.ProbeWindow).Unix(), sess.Nonce); turn.Username != want {
		t.Errorf("TURN user %q, want %q: the credentials end with the probe window of the nonce", turn.Username, want)
	}
	if !strings.Contains(first.Probes.ResolverProbeURL, sess.Nonce[2:]) || first.Probes.CSSProbeStylesheetURL != "cp/"+sess.Nonce+"-tag/1/s.css" {
		t.Errorf("probes %+v", first.Probes)
	}

	// Later in the window, with the same nonce and with another of the session.
	h.now = h.now.Add(4 * time.Minute)
	if again := h.plan(sess.SID, sess.Nonce, "", exampleEnv); again.Probes == nil || again.Probes.ICEServers[1].Username != turn.Username {
		t.Errorf("a second plan for the nonce: probes %+v, not with the TURN user %s", again.Probes, turn.Username)
	}
	later := h.plan(sess.SID, h.nonce(sess.SID), "", exampleEnv)
	if later.Probes == nil || !strings.HasPrefix(later.Probes.ICEServers[1].Username, fmt.Sprint(h.now.Add(store.ProbeWindow).Unix())) {
		t.Errorf("a later plan's probes %+v", later.Probes)
	}

	// Past the window of its nonce a page could record nothing, so it is asked for nothing.
	h.now = h.now.Add(7 * time.Minute)
	late := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	if late.Mode != "full" || late.Probes != nil || slices.Contains(late.Collect, signalICE) {
		t.Errorf("past the window: %+v, media.ice %v", late.Probes, slices.Contains(late.Collect, signalICE))
	}

	// A session that has its full payload is asked for what it lacks: here for media.ice, which
	// needs the ICE servers, and not again for the probes of the first run.
	body := payload(sess.SID, h.nonce(sess.SID), payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	if status, _, answer := h.collect(body, nil); status != http.StatusOK {
		t.Fatalf("POST /collect = %d %s", status, answer)
	}
	delta := h.plan(sess.SID, h.nonce(sess.SID), "", exampleEnv)
	if delta.Mode != "delta" || !slices.Contains(delta.Collect, signalICE) || delta.Probes == nil || len(delta.Probes.ICEServers) != 2 ||
		delta.Probes.ResolverProbeURL != "" || delta.Probes.CSSProbeStylesheetURL != "" {
		t.Errorf("a delta plan %s, probes %+v", delta.Mode, delta.Probes)
	}
}

// A plan carries the parameters of a probe only for a visitor who consented to the tier of its
// signal: the resolver probe is of T0, the others are of T1. One who consents later gets them then,
// once.
func TestProbeParametersFollowTheConsent(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.Probes = testProbes })
	sess := h.session()
	plan := func(consent string) contract.CollectionPlan {
		t.Helper()
		var req map[string]any
		if err := json.Unmarshal(planRequest(t, sess.SID, h.nonce(sess.SID), "", exampleEnv), &req); err != nil {
			t.Fatal(err)
		}
		req["consentLevel"] = consent
		body, _ := json.Marshal(req)
		r := h.do(http.MethodPost, "/plan", body, nil)
		var p contract.CollectionPlan
		if r.status != http.StatusOK {
			t.Fatalf("POST /plan = %d %s", r.status, r.body)
		}
		r.decode(t, &p)
		if p.Probes == nil {
			p.Probes = &contract.ProbeParameters{}
		}
		return p
	}
	deliver := func(n int, signals ...string) {
		t.Helper()
		if status, _, answer := h.collect(payload(sess.SID, h.nonce(sess.SID), payloadOpts{payloadID: uuid(n), signals: signals}), nil); status != http.StatusOK {
			t.Fatalf("POST /collect = %d %s", status, answer)
		}
	}
	if p := plan("T0"); p.Mode != "full" || p.Probes.CSSProbeStylesheetURL != "" || len(p.Probes.ICEServers) != 0 || p.Probes.ResolverProbeURL == "" {
		t.Errorf("T0: %s plan, %+v", p.Mode, p.Probes)
	}
	deliver(1)
	if p := plan("T0"); p.Mode == "full" || p.Probes.CSSProbeStylesheetURL != "" || p.Probes.ResolverProbeURL != "" {
		t.Errorf("T0 again: %s plan, %+v", p.Mode, p.Probes)
	}
	for _, consent := range []string{"T1", "T2"} {
		if p := plan(consent); p.Mode != "delta" || p.Probes.CSSProbeStylesheetURL == "" || len(p.Probes.ICEServers) == 0 {
			t.Errorf("%s after T0: %s plan, %+v", consent, p.Mode, p.Probes)
		}
	}
	deliver(2, "env.navigator")
	if p := plan("T1"); p.Mode != "delta" || p.Probes.CSSProbeStylesheetURL != "" || p.Probes.ResolverProbeURL != "" {
		t.Errorf("T1 again: %s plan, %+v", p.Mode, p.Probes)
	}
}

// Each probe can run without the others, and a plan mentions none that does not run.
func TestPlansWithoutProbes(t *testing.T) {
	for name, probes := range map[string]Probes{
		"none": {}, "ice": {ICEServers: testProbes.ICEServers}, "dns": {ResolverURL: testProbes.ResolverURL}, "css": {Stylesheet: testProbes.Stylesheet},
	} {
		h := newHarness(t, func(c *Config) { c.Probes = probes })
		sess := h.session()
		plan := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
		p := plan.Probes
		if (p == nil) != (name == "none") {
			t.Errorf("%s: probes %+v", name, p)
		}
		if p == nil {
			p = &contract.ProbeParameters{}
		}
		if (len(p.ICEServers) > 0) != (name == "ice") || slices.Contains(plan.Collect, signalICE) != (name == "ice") ||
			(p.ResolverProbeURL != "") != (name == "dns") || (p.CSSProbeStylesheetURL != "") != (name == "css") {
			t.Errorf("%s: probes %+v, media.ice %v", name, p, slices.Contains(plan.Collect, signalICE))
		}
	}
	h := newHarness(t, func(c *Config) {
		c.Probes, c.Rates = testProbes, DefaultRates()
		c.Rates.PlanPerPrefix = 0
		c.Rates.RequestsPerPrefix = 1
	})
	sess := h.session()
	if p := h.plan(sess.SID, sess.Nonce, "", exampleEnv); p.Mode != "none" || p.Probes != nil {
		t.Errorf("a rate-limited plan %s, probes %+v", p.Mode, p.Probes)
	}
}

// startFrom starts a session for a client and returns it.
func (h *harness) startFrom(remote string) SessionResponse {
	h.t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/session", nil)
	req.RemoteAddr = remote
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	var s SessionResponse
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &s) != nil {
		h.t.Fatalf("POST /session = %d %s", rec.Code, rec.Body)
	}
	return s
}

func probeObservation(kind string, size int) store.Observation {
	return store.Observation{Kind: kind, Signal: "net.dns.resolver", Data: json.RawMessage(`{"pad":"` + strings.Repeat("x", size) + `"}`)}
}

// The probe evidence of the sessions that one network started is bounded together, however many
// sessions and nonces it gets: what it adds past its share is refused, and counted in the bundle
// of its session, and other networks go on.
func TestProbeEvidenceOfOneNetworkIsBounded(t *testing.T) {
	ctx := context.Background()
	for name, limit := range map[string]func(*Rates){
		"records": func(r *Rates) { r.ObservationsPerPrefix = 20 },
		"bytes":   func(r *Rates) { r.ObservedPerPrefix = 20 * observationBytes },
	} {
		h := newHarness(t, func(c *Config) { c.Rates = DefaultRates(); limit(&c.Rates) })
		clock := &testClock{t: time.Unix(6000, 0)}
		h.svc.networks.now = clock.now
		stored := func(remote string, sessions, each int) (n int, last SessionResponse) {
			for range sessions {
				last = h.startFrom(remote)
				for range each {
					switch err := h.st.ObserveNonce(ctx, last.Nonce, probeObservation("dns", 1)); {
					case err == nil:
						n++
					case !errors.Is(err, store.ErrSessionFull):
						t.Fatalf("%s: %v", name, err)
					}
				}
			}
			return n, last
		}
		n, last := stored("192.0.2.77:1", 5, 10)
		if n != 20 {
			t.Errorf("%s: a network with five sessions had %d observations stored, want 20", name, n)
		}
		if dropped, err := h.st.DroppedObservations(ctx, last.SID); err != nil || dropped["dns"] != 10 {
			t.Errorf("%s: the session counts %v refused, %v", name, dropped, err)
		}
		if n, _ := stored("198.51.100.9:1", 2, 10); n != 20 {
			t.Errorf("%s: another network had %d observations stored, want 20", name, n)
		}
		if n, _ := stored("192.0.2.200:1", 1, 1); n != 0 {
			t.Errorf("%s: another address of the network had an observation stored", name)
		}
		// A nonce that is closed refuses as ever, and counts nothing.
		used := h.startFrom("192.0.2.78:1")
		if _, err := h.st.ClaimPayload(ctx, used.SID, "00000000-0000-4000-8000-000000000001", used.Nonce, true); err != nil {
			t.Fatal(err)
		}
		late := probeObservation("dns", 1)
		late.At = h.now.Add(time.Second)
		if err := h.st.ObserveNonce(ctx, used.Nonce, late); !errors.Is(err, store.ErrNonceClosed) {
			t.Errorf("%s: a closed nonce: %v", name, err)
		}
		if dropped, err := h.st.DroppedObservations(ctx, used.SID); err != nil || len(dropped) != 0 {
			t.Errorf("%s: a closed nonce counts %v, %v", name, dropped, err)
		}
		if name == "records" {
			clock.pass(time.Minute)
			if n, _ := stored("192.0.2.77:1", 1, 5); n != 5 {
				t.Errorf("a minute later the network had %d observations stored, want 5", n)
			}
		}
	}
}

// The requests of a network for probe resources count apart from those for the API: a hundred
// CSS probe loads of a page take nothing from its plan and its payload.
func TestProbeRequestsCountApart(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.Rates = DefaultRates()
		c.Rates.ProbeRequestsPerPrefix, c.Rates.RequestsPerPrefix = 3, 2
	})
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	probe, other := h.svc.CountedProbe(ok), h.svc.Counted(ok)
	get := func(handler http.Handler, remote string) int {
		req := httptest.NewRequest(http.MethodGet, "/x", nil)
		req.RemoteAddr = remote
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code == http.StatusTooManyRequests && rec.Header().Get("Retry-After") == "" {
			t.Error("a 429 without Retry-After")
		}
		return rec.Code
	}
	codes := func(handler http.Handler, remote string, n int) (list []int) {
		for range n {
			list = append(list, get(handler, remote))
		}
		return list
	}
	if got := codes(probe, "192.0.2.1:1", 4); !slices.Equal(got, []int{204, 204, 204, 429}) {
		t.Errorf("probe requests: %v", got)
	}
	if got := codes(other, "192.0.2.2:1", 3); !slices.Equal(got, []int{204, 204, 429}) {
		t.Errorf("other requests: %v", got)
	}
	if got := codes(probe, "198.51.100.1:1", 1); !slices.Equal(got, []int{204}) {
		t.Errorf("another network: %v", got)
	}
	for name, n := range h.svc.networks.m {
		if n.held != 0 {
			t.Errorf("%s holds %d bytes", name, n.held)
		}
	}
}

// quiccap stores the ClientHello of a QUIC connection as the content of its quic-initial capture:
// ja4Quic is computed from it. The connection has no TLS over TCP, whatever its capture holds.
func TestJA4QuicOfTheInitial(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	id := store.NewID("c")
	if err := h.st.OpenConn(ctx, store.Conn{ID: id, Transport: "quic", Listener: "quic", Local: "198.51.100.1:443", Remote: "192.0.2.10:51001", AcceptedAt: h.now.Add(-time.Second)}); err != nil {
		t.Fatal(err)
	}
	h.capture(id, store.CaptureQUICInitial, tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message(), map[string]any{"complete": true})
	if err := h.st.BindConn(ctx, id, sess.SID); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Values map[string]string `json:"values"`
	}
	var records []byte
	for _, f := range h.manifest(sess.SID).Files {
		data, err := h.st.Blobs().Get(ctx, f.SHA256)
		if err != nil {
			t.Fatal(err)
		}
		switch f.Path {
		case NetworkDerivedPath:
			if err := json.Unmarshal(data, &doc); err != nil {
				t.Fatal(err)
			}
		case "network/signals.jsonl":
			records = data
		}
	}
	if !strings.HasPrefix(doc.Values["ja4Quic"], "q13") || !strings.HasPrefix(doc.Values["ja4"], "t13") {
		t.Errorf("derived values %v", doc.Values)
	}
	for _, line := range bytes.Split(bytes.TrimSpace(records), []byte("\n")) {
		var rec ServerRecord
		if err := json.Unmarshal(line, &rec); err != nil {
			t.Fatal(err)
		}
		switch rec.ID {
		case "net.tls.clienthello":
			if rec.Raw["connId"] == id || len(rec.Raw["connections"].([]any)) != 1 {
				t.Errorf("net.tls.clienthello lists the QUIC connection: %v", rec.Raw)
			}
		case "net.http3.quic":
			if conns := rec.Raw["connections"].([]any); len(conns) != 1 || conns[0].(map[string]any)["connId"] != id {
				t.Errorf("net.http3.quic = %v", rec.Raw)
			}
		}
	}
	// A first flight whose ClientHello did not arrive whole has no fingerprint, and stops nothing.
	cut := store.NewID("c")
	if err := h.st.OpenConn(ctx, store.Conn{ID: cut, Transport: "quic", AcceptedAt: h.now}); err != nil {
		t.Fatal(err)
	}
	h.capture(cut, store.CaptureQUICInitial, []byte{1, 0, 4}, nil)
	rec, _, err := h.st.ConnRecord(ctx, cut)
	if err != nil {
		t.Fatal(err)
	}
	if d, err := deriveConn(ctx, rec, h.st.Blobs()); err != nil || len(d.Errors) != 1 || !strings.HasPrefix(d.Errors[0], "quic-initial: ") {
		t.Errorf("a cut ClientHello: %+v, %v", d, err)
	}
	// Neither has one whose ClientHello may be another than the handshake's, whatever it is.
	other := store.NewID("c")
	if err := h.st.OpenConn(ctx, store.Conn{ID: other, Transport: "quic", AcceptedAt: h.now}); err != nil {
		t.Fatal(err)
	}
	h.capture(other, store.CaptureQUICInitial, tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message(), map[string]any{"complete": false})
	if rec, _, err = h.st.ConnRecord(ctx, other); err != nil {
		t.Fatal(err)
	}
	d, err := deriveConn(ctx, rec, h.st.Blobs())
	if err != nil || len(d.Errors) != 1 {
		t.Errorf("a ClientHello that is not the handshake's: %+v, %v", d, err)
	}
	for name, r := range d.Fingerprints {
		if r.Value != nil && *r.Value != "" {
			t.Errorf("a ClientHello that is not the handshake's has the %s %s", name, *r.Value)
		}
	}
}
