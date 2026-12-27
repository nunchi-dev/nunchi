package ingest

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap/h2test"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/syncap/syntest"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

type harness struct {
	t      *testing.T
	svc    *Service
	st     *store.Store
	mux    *http.ServeMux
	signer *bundle.Signer
	now    time.Time
	connID string
	tokens map[string]string // sid → secret cookie token
}

func newHarness(t *testing.T, mutate func(*Config)) *harness {
	t.Helper()
	return newHarnessOver(t, mutate, nil)
}

// newHarnessOver is newHarness over the blob store that blobs returns, given the in-memory one
// and the harness clock; nil keeps the in-memory one.
func newHarnessOver(t *testing.T, mutate func(*Config), blobs func(*store.MemoryBlobs, func() time.Time) store.Blobs) *harness {
	t.Helper()
	return newHarnessOn(t, mutate, blobs, nil)
}

// newHarnessOn is newHarnessOver over the backend that backend returns, given the in-memory one;
// nil keeps the in-memory one.
func newHarnessOn(t *testing.T, mutate func(*Config), blobs func(*store.MemoryBlobs, func() time.Time) store.Blobs, backend func(store.Backend) store.Backend) *harness {
	t.Helper()
	h := &harness{t: t, now: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC), tokens: map[string]string{}}
	clock := func() time.Time { return h.now }
	mem := store.NewMemoryBlobs()
	mem.Now = clock
	var b store.Blobs = mem
	if blobs != nil {
		b = blobs(mem, clock)
	}
	var back store.Backend = store.NewMemoryBackend(clock)
	if backend != nil {
		back = backend(back)
	}
	h.st = store.New(back, b, store.Options{Now: clock})
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	h.signer = bundle.NewSigner(priv)
	cfg := Config{
		Origin: "lab", Server: contract.Build{Version: "0.0.0-test", BuildHash: "test"}, Signer: h.signer,
		Now: clock,
		Env: json.RawMessage(`{"specVersion":1,"name":"chromium-linux-swiftshader","runner":"docker-playwright","os":{"family":"linux","version":"ubuntu-24.04","arch":"x86_64"},"browser":{"name":"chromium","version":"pinned-by-image"}}`),
	}
	if mutate != nil {
		mutate(&cfg)
	}
	h.svc, err = New(cfg, h.st)
	if err != nil {
		t.Fatal(err)
	}
	h.mux = http.NewServeMux()
	h.svc.Register(h.mux)
	return h
}

// openConn records a TLS connection with Chrome-like captures, as the front server does.
func (h *harness) openConn(grease uint16) string {
	h.t.Helper()
	ctx := context.Background()
	id := store.NewID("c")
	if err := h.st.OpenConn(ctx, store.Conn{ID: id, Transport: "tcp", Listener: "tls", Local: "198.51.100.1:443", Remote: "192.0.2.10:51000", AcceptedAt: h.now}); err != nil {
		h.t.Fatal(err)
	}
	h.svc.TrackConn(id)
	syn := syntest.LinuxSYN(netip.MustParseAddrPort("192.0.2.10:51000"), netip.MustParseAddrPort("198.51.100.1:443"))
	h.capture(id, store.CaptureSYN, syn.Bytes(), nil)
	msg := tlstest.ChromeLike(grease, 0x1a1a, nil).Message()
	h.capture(id, store.CaptureTLSClientHello, msg, TLSMeta{Records: []tlscap.Record{{Version: 0x0301, Length: len(msg)}}})
	h.capture(id, store.CaptureHTTP2Preface, h2test.Chrome(), nil)
	h.connID = id
	return id
}

// sealPending runs the reseal sweep as the maintenance loop does once the minute of the reseals
// filed so far is over: an upload after its session's first in a minute is sealed by it.
func (h *harness) sealPending() {
	h.t.Helper()
	h.now = h.now.Add(store.LateObservationGrace).Truncate(time.Minute).Add(time.Minute)
	if _, err := h.svc.SweepReseals(context.Background()); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) capture(id, kind string, content []byte, meta any) {
	h.t.Helper()
	if _, err := h.st.AddCapture(context.Background(), id, kind, "application/octet-stream", content, meta); err != nil {
		h.t.Fatal(err)
	}
}

type reply struct {
	status int
	body   []byte
	header http.Header
}

func (r reply) decode(t *testing.T, v any) {
	t.Helper()
	if err := json.Unmarshal(r.body, v); err != nil {
		t.Fatalf("decode %s: %v", r.body, err)
	}
}

func (h *harness) do(method, path string, body []byte, hdr map[string]string) reply {
	h.t.Helper()
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	req.RemoteAddr = "192.0.2.10:51000"
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	if h.connID != "" {
		req = req.WithContext(store.WithConnID(req.Context(), h.connID))
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return reply{status: rec.Code, body: rec.Body.Bytes(), header: rec.Header()}
}

func (h *harness) session() SessionResponse {
	h.t.Helper()
	r := h.do(http.MethodPost, "/session", nil, nil)
	if r.status != http.StatusOK {
		h.t.Fatalf("POST /session = %d %s", r.status, r.body)
	}
	var s SessionResponse
	r.decode(h.t, &s)
	// The cookie holds a secret token, never the public session id.
	cookie := (&http.Response{Header: r.header}).Cookies()
	if len(cookie) != 1 || cookie[0].Name != "nunchi_sid" || !store.TokenRE.MatchString(cookie[0].Value) ||
		strings.Contains(cookie[0].Value, s.SID) || !cookie[0].HttpOnly || strings.Contains(string(r.body), cookie[0].Value) {
		h.t.Fatalf("cookie = %q, body %s", r.header.Get("Set-Cookie"), r.body)
	}
	h.tokens[s.SID] = cookie[0].Value
	return s
}

// cookie returns the Cookie header of a session's holder.
func (h *harness) cookie(sid string) map[string]string {
	return map[string]string{"Cookie": "nunchi_sid=" + h.tokens[sid]}
}

var exampleEnv = map[string]any{
	"userAgent":           "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
	"uaBrands":            []string{"Chromium/143", "Not A(Brand/24"},
	"platform":            "Linux x86_64",
	"languages":           []string{"en-US", "en"},
	"timeZone":            "UTC",
	"screen":              []int{1280, 800, 24},
	"devicePixelRatio":    1,
	"hardwareConcurrency": 8,
}

func planRequest(t *testing.T, sid, nonce, lastPlan string, env map[string]any) []byte {
	t.Helper()
	envJSON, _ := json.Marshal(env)
	digest, err := EnvDigest(envJSON)
	if err != nil {
		t.Fatal(err)
	}
	req := map[string]any{
		"planRequestVersion": 1, "sid": sid, "nonce": nonce, "sdk": map[string]string{"version": "0.0.0", "buildHash": "dev"},
		"registryVersion": contract.RegistryVersion, "consentLevel": "T1", "envDigest": digest, "env": json.RawMessage(envJSON),
	}
	if lastPlan != "" {
		req["lastPlanId"] = lastPlan
	}
	data, _ := json.Marshal(req)
	return data
}

func (h *harness) plan(sid, nonce, lastPlan string, env map[string]any) contract.CollectionPlan {
	h.t.Helper()
	r := h.do(http.MethodPost, "/plan", planRequest(h.t, sid, nonce, lastPlan, env), nil)
	if r.status != http.StatusOK {
		h.t.Fatalf("POST /plan = %d %s", r.status, r.body)
	}
	if err := h.svc.Validator().Validate(SchemaCollectionPlan, r.body); err != nil {
		h.t.Fatalf("plan violates the schema: %v\n%s", err, r.body)
	}
	var p contract.CollectionPlan
	r.decode(h.t, &p)
	return p
}

type payloadOpts struct {
	payloadID, mode, planID, envDigest string
	signals                            []string
	blobs                              []map[string]any
	skipped                            []map[string]string
	probes                             map[string]any
}

func uuid(n int) string { return fmt.Sprintf("0192f4a1-7b3c-7e2d-9a10-%012x", n) }

func payload(sid, nonce string, o payloadOpts) []byte {
	if o.mode == "" {
		o.mode = "full"
	}
	if o.envDigest == "" {
		envJSON, _ := json.Marshal(exampleEnv)
		o.envDigest, _ = EnvDigest(envJSON)
	}
	var signals []json.RawMessage
	for _, id := range o.signals {
		raw := `null`
		if id == "env.navigator" {
			raw = `{"userAgent":"Mozilla/5.0 <x>","platform":"Linux x86_64","languages":["en-US","en"],"value":1.50}`
		}
		// A record carries its collector's current version, as the SDK sends it: an older one is
		// stale and planned again.
		v := 1
		for _, m := range contract.Signals {
			if m.ID == id {
				v = m.Version
			}
		}
		signals = append(signals, json.RawMessage(fmt.Sprintf(`{"id":%q,"v":%d,"ctx":"window","ok":true,"err":null,"ms":0.8,"raw":%s}`, id, v, raw)))
	}
	p := map[string]any{
		"payloadVersion": 1, "sid": sid, "nonce": nonce, "payloadId": o.payloadID, "attempt": 1, "mode": o.mode,
		"envDigest": o.envDigest, "sdk": map[string]string{"version": "0.0.0", "buildHash": "dev"},
		"registryVersion": contract.RegistryVersion, "consentLevel": "T1", "startedAt": "2026-12-02T09:00:00.000Z",
		"signals": signals, "page": map[string]string{"origin": "https://lab.example", "path": "/"},
	}
	if signals == nil {
		p["signals"] = []any{}
	}
	if o.planID != "" {
		p["planId"] = o.planID
	}
	if o.blobs != nil {
		p["blobs"] = o.blobs
	}
	if o.skipped != nil {
		p["skipped"] = o.skipped
	}
	if o.probes != nil {
		p["probes"] = o.probes
	}
	data, _ := canonjson.Marshal(p) // like JSON.stringify: no HTML escaping
	return data
}

func (h *harness) collect(body []byte, hdr map[string]string) (int, CollectResponse, []byte) {
	h.t.Helper()
	r := h.do(http.MethodPost, "/collect", body, hdr)
	var resp CollectResponse
	if r.status == http.StatusOK {
		r.decode(h.t, &resp)
	}
	return r.status, resp, r.body
}

func TestSessionPlanCollectBundle(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()

	p := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	if p.Mode != "full" || p.Reason != "new-browser" || !slices.Contains(p.Collect, "env.navigator") || slices.Contains(p.Collect, "net.tls.clienthello") {
		t.Fatalf("first plan = %+v", p)
	}
	if slices.Contains(p.Collect, "hw.geolocation") || slices.Contains(p.Collect, "storage.legacy-supercookies") {
		t.Errorf("plan asks for signals above the consent tier or excluded: %v", p.Collect)
	}

	body := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: p.PlanID, signals: []string{"env.navigator"}})
	status, resp, raw := h.collect(body, nil)
	if status != http.StatusOK || resp.Status != "stored" || resp.Segment != 1 {
		t.Fatalf("POST /collect = %d %s", status, raw)
	}
	// fetch and sendBeacon deliver the same payload twice: one segment only.
	status, resp, raw = h.collect(body, nil)
	if status != http.StatusOK || resp.Status != "duplicate" {
		t.Fatalf("duplicate POST /collect = %d %s", status, raw)
	}
	if segs, _ := h.st.Segments(context.Background(), sess.SID); len(segs) != 1 {
		t.Fatalf("%d segments after a duplicate send, want 1", len(segs))
	}

	m := h.manifest(sess.SID)
	if len(m.Segments) != 1 || m.Segments[0].PayloadID != uuid(1) || m.Segments[0].PlanID != p.PlanID {
		t.Errorf("segments = %+v", m.Segments)
	}
	paths := map[string]contract.FileEntry{}
	for _, f := range m.Files {
		paths[f.Path] = f
	}
	for _, want := range []string{"client/signals.jsonl", "client/payloads/" + uuid(1) + ".json", "network/tls-clienthello.bin",
		"network/h2-preface.bin", "network/syn.pcapng", "network/connections.jsonl", "network/signals.jsonl", NetworkDerivedPath} {
		if _, ok := paths[want]; !ok {
			t.Errorf("bundle lacks %s (files: %v)", want, m.Files)
		}
	}
	if m.Origin != "lab" || m.Env == nil || m.Signature == nil || m.ConsentLevel != "T1" || m.RetainUntil == "" {
		t.Errorf("manifest header = %+v", m)
	}
	if m.Algorithms["ja4"] != "ja4-v1" || m.Algorithms["akamaiH2"] != "akamai-h2-v1" || m.Algorithms["p0f"] != "p0f-v1" {
		t.Errorf("algorithms = %v", m.Algorithms)
	}
	for _, c := range []string{"env.navigator", "net.tls.clienthello", "net.http2.frames", "net.tcp.syn", "storage.session-correlation"} {
		if !slices.ContainsFunc(m.Collectors, func(r contract.CollectorRef) bool { return r.ID == c }) {
			t.Errorf("collectors lack %s: %v", c, m.Collectors)
		}
	}

	// Export, verify every file, the Merkle root and the signature, and read the records back.
	dir := filepath.Join(t.TempDir(), "bundle")
	if err := bundle.ExportDir(context.Background(), m, h.st.Blobs(), dir); err != nil {
		t.Fatal(err)
	}
	if _, err := bundle.ReadDir(dir, h.signer.Public()); err != nil {
		t.Fatal(err)
	}
	manifestJSON, _ := os.ReadFile(filepath.Join(dir, "manifest.json"))
	if err := h.svc.Validator().Validate(SchemaEvidenceBundle, manifestJSON); err != nil {
		t.Fatalf("exported manifest violates the schema: %v", err)
	}
	assertCanonical(t, dir, m)
	signals, _ := os.ReadFile(filepath.Join(dir, "client", "signals.jsonl"))
	// Values are kept, the form is canonical: 1.50 becomes 1.5, members are sorted, < stays literal.
	if !strings.Contains(string(signals), `"raw":{"languages":["en-US","en"],"platform":"Linux x86_64","userAgent":"Mozilla/5.0 <x>","value":1.5}`) {
		t.Errorf("signal record = %s", signals)
	}
	envelope, _ := os.ReadFile(filepath.Join(dir, "client", "payloads", uuid(1)+".json"))
	if !strings.Contains(string(envelope), `"page":{"origin":"https://lab.example","path":"/"}`) || !strings.Contains(string(envelope), `"signals":[{"ctx":"window"`) {
		t.Errorf("payload envelope = %s", envelope)
	}
	var network struct {
		Algorithms     map[string]string `json:"algorithms"`
		DerivedVersion int               `json:"derivedVersion"`
		Values         map[string]string `json:"values"`
	}
	data, _ := os.ReadFile(filepath.Join(dir, "derived", "network.json"))
	if err := json.Unmarshal(data, &network); err != nil || network.DerivedVersion != 1 {
		t.Fatalf("network.json: %v %s", err, data)
	}
	for name, want := range map[string]string{
		"ja4":      "t13d1516h2_8daaf6152771_e5627efa2ab1",
		"akamaiH2": "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p",
		"p0f":      "4:64+0:0:1460:mss*44,7:mss,sok,ts,nop,ws:df,id+:0",
	} {
		if network.Values[name] != want || network.Algorithms[name] == "" {
			t.Errorf("network.json %s = %q (%s), want %q", name, network.Values[name], network.Algorithms[name], want)
		}
	}
	records := map[string]ServerRecord{}
	lines, _ := os.ReadFile(filepath.Join(dir, "network", "signals.jsonl"))
	for _, line := range strings.Split(strings.TrimSpace(string(lines)), string(rune(10))) {
		var r ServerRecord
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("network/signals.jsonl line %s: %v", line, err)
		}
		if r.Ctx != "server" || !r.OK || r.V != 1 {
			t.Errorf("record header = %+v", r)
		}
		records[r.ID] = r
	}
	for _, id := range []string{"net.ip.intel", "net.tcp.syn", "net.tls.clienthello", "net.tls.resumption", "net.http2.frames", "net.http.headers", "storage.session-correlation"} {
		if _, ok := records[id]; !ok {
			t.Errorf("network/signals.jsonl lacks %s", id)
		}
	}
	if ch := records["net.tls.clienthello"].Raw; ch["recordVersion"] != float64(0x0301) || ch["connId"] != h.connID || len(ch["connections"].([]any)) != 1 {
		t.Errorf("net.tls.clienthello raw = %v", ch)
	}
	if hd := records["net.http.headers"].Raw; hd["protocol"] != "h2" || hd["method"] != "GET" || hd["headers"].([]any)[0].([]any)[0] != ":method" {
		t.Errorf("net.http.headers raw = %v", hd)
	}
	// Without IP intelligence sources, net.ip.intel holds the fields of the address alone.
	if ip := records["net.ip.intel"].Raw; ip["ip"] != "192.0.2.10" || ip["prefix"] != "192.0.2.0/24" || ip["ipVersion"] != float64(4) ||
		ip["asn"] != nil || ip["tor"] != nil || ip["connId"] != h.connID || len(ip["sources"].([]any)) != 0 {
		t.Errorf("net.ip.intel raw = %v", ip)
	}

	// Rebuilding the same state yields the same manifest.
	d1, _, _ := h.st.BundleOf(context.Background(), sess.SID)
	if _, err := h.svc.RebuildBundle(context.Background(), sess.SID); err != nil {
		t.Fatal(err)
	}
	if d2, _, _ := h.st.BundleOf(context.Background(), sess.SID); d1 != d2 {
		t.Errorf("rebuild changed the manifest: %s vs %s", d1, d2)
	}
}

// assertCanonical checks that every JSON document and JSON Lines record of an exported bundle is
// canonical JSON (docs/specs/evidence-bundle.md).
func assertCanonical(t *testing.T, dir string, m *contract.BundleManifest) {
	t.Helper()
	check := func(name string, doc []byte) {
		canon, err := canonjson.Canonicalize(doc)
		if err != nil || string(canon) != strings.TrimSuffix(string(doc), string(rune(10))) {
			t.Errorf("%s is not canonical JSON: %s", name, doc)
		}
	}
	manifest, _ := os.ReadFile(filepath.Join(dir, "manifest.json"))
	check("manifest.json", manifest)
	for _, f := range m.Files {
		data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(f.Path)))
		if err != nil {
			t.Fatal(err)
		}
		switch {
		case strings.HasSuffix(f.Path, ".json"):
			check(f.Path, data)
		case strings.HasSuffix(f.Path, ".jsonl"):
			for _, line := range strings.SplitAfter(string(data), string(rune(10))) {
				if line != "" {
					check(f.Path, []byte(line))
				}
			}
		}
	}
}

func (h *harness) manifest(sid string) *contract.BundleManifest {
	h.t.Helper()
	m, ok, err := h.svc.Manifest(context.Background(), sid)
	if err != nil || !ok {
		h.t.Fatalf("manifest: %v %v", ok, err)
	}
	if err := bundle.VerifyManifest(m, h.signer.Public()); err != nil {
		h.t.Fatal(err)
	}
	return m
}

func TestPlanRefreshRules(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	first := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	// The run left everything but one signal for the visitor's interaction.
	var waiting []map[string]string
	for _, id := range first.Collect {
		if id != "env.navigator" {
			waiting = append(waiting, map[string]string{"id": id, "reason": "user-activation"})
		}
	}
	_, stored, _ := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: first.PlanID, signals: []string{"env.navigator"}, skipped: waiting}), nil)

	// The payload consumed its nonce: a plan with it is refused, the follow-up nonce works.
	if r := h.do(http.MethodPost, "/plan", planRequest(t, sess.SID, sess.Nonce, first.PlanID, exampleEnv), nil); r.status != http.StatusConflict {
		t.Errorf("plan with the consumed nonce = %d %s", r.status, r.body)
	}
	delta := h.plan(sess.SID, stored.Nonce, first.PlanID, exampleEnv)
	if delta.Mode != "delta" || delta.Reason != "stale" || slices.Contains(delta.Collect, "env.navigator") || len(delta.Collect) != len(first.Collect)-1 {
		t.Fatalf("plan after a partial payload = %+v", delta)
	}

	// Deliver everything else (unsupported collectors count as attempted).
	var rest []string
	var skipped []map[string]string
	for i, id := range delta.Collect {
		if i%5 == 0 {
			skipped = append(skipped, map[string]string{"id": id, "reason": "unsupported"})
		} else {
			rest = append(rest, id)
		}
	}
	status, second, raw := h.collect(payload(sess.SID, stored.Nonce, payloadOpts{payloadID: uuid(2), mode: "delta", planID: delta.PlanID, signals: rest, skipped: skipped}), nil)
	if status != http.StatusOK {
		t.Fatalf("delta payload = %d %s", status, raw)
	}
	if hb := h.plan(sess.SID, second.Nonce, delta.PlanID, exampleEnv); hb.Mode != "heartbeat" || hb.Reason != "fresh" || len(hb.Collect) != 0 {
		t.Errorf("plan when everything is fresh = %+v", hb)
	}

	// A refresh of every session is due once in it, so nothing is asked again an hour later.
	h.now = h.now.Add(time.Hour)
	if hb := h.plan(sess.SID, h.nonce(sess.SID), delta.PlanID, exampleEnv); hb.Mode != "heartbeat" {
		t.Errorf("plan an hour later = %+v", hb)
	}

	// A new session has a bundle of its own, so it collects everything, whatever the same browser
	// delivered before: a lastPlanId links it to nothing, and neither does the visitor cookie.
	ctx := context.Background()
	token, err := newVisitorToken()
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.AddVisitorSession(ctx, visitorID(token), sess.SID, 24*time.Hour); err != nil {
		t.Fatal(err)
	}
	next := h.session()
	for _, cookie := range []string{"", FirstPartyCookie + "=" + token} {
		r := h.do(http.MethodPost, "/plan", planRequest(t, next.SID, next.Nonce, delta.PlanID, exampleEnv), map[string]string{"Cookie": cookie})
		var p contract.CollectionPlan
		r.decode(t, &p)
		if p.Mode != "full" || p.Reason != "new-browser" || !slices.Equal(p.Collect, first.Collect) {
			t.Errorf("plan of a new session = %+v", p)
		}
	}

	// A changed environment asks for everything again, and a session kept for longer (a lab one)
	// asks for an M signal again after a week, though not yet for an S signal.
	changed := map[string]any{}
	for k, v := range exampleEnv {
		changed[k] = v
	}
	changed["timeZone"] = "Asia/Seoul"
	if p := h.plan(sess.SID, h.nonce(sess.SID), "", changed); p.Mode != "full" || p.Reason != "env-changed" {
		t.Errorf("plan after an environment change = %+v", p)
	}
	stability := map[string]string{}
	for _, m := range contract.Signals {
		stability[m.ID] = m.Stability
	}
	h.now = h.now.Add(8 * 24 * time.Hour)
	p := h.plan(sess.SID, h.nonce(sess.SID), "", exampleEnv)
	due := map[string]bool{}
	for _, id := range p.Collect {
		due[stability[id]] = true
	}
	if p.Mode != "delta" || !due["M"] || due["S"] {
		t.Errorf("plan after 8 days = %+v", p)
	}
}

func TestCollectRejections(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()

	if status, _, _ := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1)}), nil); status != http.StatusOK {
		t.Fatalf("first payload = %d", status)
	}
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(2)}), nil); status != http.StatusConflict || !strings.Contains(string(raw), "nonce-reused") {
		t.Errorf("nonce reused by another payload = %d %s", status, raw)
	}
	if status, _, _ := h.collect(payload(sess.SID, "n_not_issued_by_us", payloadOpts{payloadID: uuid(3)}), nil); status != http.StatusForbidden {
		t.Errorf("unknown nonce = %d", status)
	}
	if status, _, _ := h.collect([]byte(`{"payloadVersion":1}`), nil); status != http.StatusBadRequest {
		t.Errorf("invalid payload = %d", status)
	}
	if r := h.do(http.MethodPost, "/plan", []byte(strings.Replace(string(planRequest(t, sess.SID, sess.Nonce, "", exampleEnv)), `"timeZone":"UTC"`, `"timeZone":"UTC+1"`, 1)), nil); r.status != http.StatusBadRequest || !strings.Contains(string(r.body), "env-digest-mismatch") {
		t.Errorf("plan with a wrong envDigest = %d %s", r.status, r.body)
	}

	n, _ := h.st.IssueNonce(context.Background(), sess.SID)
	blob := []byte("pcm samples")
	zeros := strings.Repeat("0", 64)
	bad := []map[string]any{{"ref": zeros, "mediaType": "application/vnd.nunchi.pcm-f32le", "sha256": zeros, "bytes": len(blob), "encoding": "base64", "data": base64.StdEncoding.EncodeToString(blob)}}
	if status, _, raw := h.collect(payload(sess.SID, n, payloadOpts{payloadID: uuid(4), blobs: bad}), nil); status != http.StatusBadRequest || !strings.Contains(string(raw), "invalid-blob") {
		t.Errorf("inline blob with a wrong digest = %d %s", status, raw)
	}
	bad[0]["sha256"] = store.Digest(blob) // ref no longer equals sha256
	if status, _, raw := h.collect(payload(sess.SID, n, payloadOpts{payloadID: uuid(4), blobs: bad}), nil); status != http.StatusBadRequest || !strings.Contains(string(raw), "must equal its sha256") {
		t.Errorf("blob ref other than its sha256 = %d %s", status, raw)
	}
	// The failed payloads released their claim, so a corrected retry with the same nonce succeeds.
	bad[0]["ref"] = store.Digest(blob)
	if status, _, raw := h.collect(payload(sess.SID, n, payloadOpts{payloadID: uuid(4), blobs: bad}), nil); status != http.StatusOK {
		t.Errorf("corrected retry = %d %s", status, raw)
	}
	if blobs := h.manifest(sess.SID).Files; !slices.ContainsFunc(blobs, func(f contract.FileEntry) bool { return f.Path == "client/blobs/"+store.Digest(blob)+".f32" }) {
		t.Errorf("inline blob missing from the bundle: %v", blobs)
	}
}

func (h *harness) nonce(sid string) string {
	h.t.Helper()
	n, err := h.st.IssueNonce(context.Background(), sid)
	if err != nil {
		h.t.Fatal(err)
	}
	return n
}

func TestCollectLimits(t *testing.T) {
	h := newHarness(t, nil)
	sid := h.session().SID
	many := make([]string, 513)
	for i := range many {
		many[i] = "env.navigator"
	}
	if status, _, raw := h.collect(payload(sid, h.nonce(sid), payloadOpts{payloadID: uuid(1), signals: many}), nil); status != http.StatusRequestEntityTooLarge {
		t.Errorf("513 signals = %d %s", status, raw)
	}
	big := bytes.Repeat([]byte(" "), 16<<20+1)
	if status, _, _ := h.collect(big, nil); status != http.StatusRequestEntityTooLarge {
		t.Errorf("17 MiB body = %d", status)
	}
	var gz bytes.Buffer
	zw, _ := gzip.NewWriterLevel(&gz, gzip.NoCompression)
	zw.Write(bytes.Repeat([]byte("x"), 5<<20))
	zw.Close()
	if status, _, _ := h.collect(gz.Bytes(), map[string]string{"Content-Encoding": "gzip"}); status != http.StatusRequestEntityTooLarge {
		t.Errorf("compressed body over 4 MiB = %d", status)
	}

	// gzip bodies are accepted with or without Content-Encoding (sendBeacon cannot set it).
	for i, hdr := range []map[string]string{{"Content-Encoding": "gzip"}, nil} {
		var buf bytes.Buffer
		zw := gzip.NewWriter(&buf)
		zw.Write(payload(sid, h.nonce(sid), payloadOpts{payloadID: uuid(10 + i)}))
		zw.Close()
		if status, resp, raw := h.collect(buf.Bytes(), hdr); status != http.StatusOK || resp.Status != "stored" {
			t.Errorf("gzip payload %d = %d %s", i, status, raw)
		}
	}
}

func TestRateLimits(t *testing.T) {
	h := newHarness(t, nil)
	sid := h.session().SID
	var last int
	for i := range 21 {
		last, _, _ = h.collect(payload(sid, h.nonce(sid), payloadOpts{payloadID: uuid(100 + i)}), nil)
	}
	if last != http.StatusTooManyRequests {
		t.Errorf("21st payload in a minute = %d, want 429", last)
	}
	planNonce := h.nonce(sid)
	var p contract.CollectionPlan
	for range 11 {
		p = h.plan(sid, planNonce, "", exampleEnv)
	}
	if p.Mode != "none" || p.Reason != "rate-limited" {
		t.Errorf("11th plan in a minute = %+v", p)
	}
	h.now = h.now.Add(time.Minute)
	if p := h.plan(sid, planNonce, "", exampleEnv); p.Mode == "none" {
		t.Errorf("plan limit did not reset: %+v", p)
	}
}

func TestBlobUploadAfterPayload(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	pcm := bytes.Repeat([]byte{0, 0, 0x80, 0x3f}, 64)
	digest := store.Digest(pcm)
	ref := []map[string]any{{"ref": digest, "mediaType": "application/vnd.nunchi.pcm-f32le", "sha256": digest, "bytes": len(pcm), "encoding": "upload"}}
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), blobs: ref}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	for _, f := range h.manifest(sess.SID).Files {
		if strings.HasPrefix(f.Path, "client/blobs/") {
			t.Fatalf("blob listed before it was uploaded: %s", f.Path)
		}
	}
	cookie := h.cookie(sess.SID)
	if r := h.do(http.MethodPut, "/blobs/"+digest, []byte("other content"), cookie); r.status != http.StatusBadRequest {
		t.Errorf("mismatching upload = %d %s", r.status, r.body)
	}
	if r := h.do(http.MethodPut, "/blobs/"+digest, pcm, nil); r.status != http.StatusForbidden {
		t.Errorf("upload without a session = %d", r.status)
	}
	if r := h.do(http.MethodPut, "/blobs/"+digest, pcm, cookie); r.status != http.StatusCreated {
		t.Errorf("upload = %d %s", r.status, r.body)
	}
	// Without the cookie, the public session id alone proves nothing; with a nonce of the session it
	// does, as for a payload.
	for name, hdr := range map[string]map[string]string{
		"public sid alone":    {"Nunchi-Sid": sess.SID},
		"the sid as a cookie": {"Cookie": "nunchi_sid=" + sess.SID},
		"another session's":   {"Nunchi-Sid": sess.SID, "Nunchi-Nonce": h.session().Nonce},
		"an unknown nonce":    {"Nunchi-Sid": sess.SID, "Nunchi-Nonce": "n_0000000000000000000000000000000000"},
	} {
		if r := h.do(http.MethodPut, "/blobs/"+digest, pcm, hdr); r.status != http.StatusForbidden {
			t.Errorf("upload with %s = %d %s", name, r.status, r.body)
		}
	}
	if r := h.do(http.MethodPut, "/blobs/"+digest, pcm, map[string]string{"Nunchi-Sid": sess.SID, "Nunchi-Nonce": sess.Nonce}); r.status != http.StatusOK {
		t.Errorf("repeated upload with the session's nonce = %d %s", r.status, r.body)
	}
	h.sealPending() // the refused upload resealed in this minute, so the sweep seals this one
	found := false
	for _, f := range h.manifest(sess.SID).Files {
		if f.Path == "client/blobs/"+digest+".f32" && f.Role == bundle.RoleClientBlob && f.Bytes == int64(len(pcm)) {
			found = true
		}
	}
	if !found {
		t.Errorf("uploaded blob missing from the bundle")
	}
}

func TestIdenticalCapturesShareOneFile(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	a := h.openConn(0x0a0a)
	sess := h.session()
	h.now = h.now.Add(time.Second) // connections are ordered by accept time
	b := h.openConn(0x0a0a)        // the same ClientHello bytes on a second connection
	h.session()
	h.now = h.now.Add(time.Second)
	c := h.openConn(0x5a5a) // other GREASE values: different bytes
	if r := h.do(http.MethodPost, "/session", nil, h.cookie(sess.SID)); !strings.Contains(string(r.body), sess.SID) {
		t.Fatalf("the cookie did not resume the session: %s", r.body)
	}
	if err := h.st.ObserveNonce(ctx, sess.Nonce, store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"resolver":"192.0.2.53"}`)}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{a, b, c} {
		_ = h.st.BindConn(ctx, id, sess.SID)
	}
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	// The observation waits while its nonce can still claim a payload; the payload releases it.
	for _, f := range h.manifest(sess.SID).Files {
		if f.Path == "network/dns.jsonl" {
			t.Errorf("observations of an open nonce were sealed")
		}
	}
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1)}), nil); status != http.StatusOK {
		t.Fatalf("payload = %d %s", status, raw)
	}
	files := map[string]contract.FileEntry{}
	for _, f := range h.manifest(sess.SID).Files {
		files[f.Path] = f
	}
	if f := files["network/tls-clienthello.bin"]; f.Occurrences != 2 {
		t.Errorf("tls-clienthello.bin occurrences = %d, want 2", f.Occurrences)
	}
	if _, ok := files["network/tls-clienthello-2.bin"]; !ok {
		t.Errorf("distinct ClientHello missing: %v", files)
	}
	if f := files["network/h2-preface.bin"]; f.Occurrences != 3 {
		t.Errorf("h2-preface.bin occurrences = %d, want 3", f.Occurrences)
	}
	if _, ok := files["network/dns.jsonl"]; !ok {
		t.Errorf("probe observations missing: %v", files)
	}
	if slices.ContainsFunc(h.manifest(sess.SID).Collectors, func(r contract.CollectorRef) bool { return r.ID == "net.dns.resolver" }) == false {
		t.Errorf("net.dns.resolver not listed as a collector")
	}
}

func TestIPIntelRecords(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	a := h.openConn(0x0a0a)
	sess := h.session()
	h.now = h.now.Add(time.Second)
	b := h.openConn(0x5a5a)
	lookup := ipintel.Basic(netip.MustParseAddr("192.0.2.10"))
	asn, tor := uint32(64496), true
	lookup.ASN, lookup.Tor = &asn, &tor
	data, _ := json.Marshal(lookup)
	if err := h.st.ObserveConn(ctx, b, store.Observation{Kind: ipintel.Kind, Signal: ipintel.Signal, Data: data}); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{a, b} {
		_ = h.st.BindConn(ctx, id, sess.SID)
	}
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	files := map[string]contract.FileEntry{}
	for _, f := range h.manifest(sess.SID).Files {
		files[f.Path] = f
	}
	if _, ok := files["network/ip-intel.jsonl"]; !ok {
		t.Errorf("the lookup is not kept as network/ip-intel.jsonl: %v", files)
	}
	lines, err := h.st.Blobs().Get(ctx, files["network/signals.jsonl"].SHA256)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	for _, line := range strings.Split(strings.TrimSpace(string(lines)), string(rune(10))) {
		var r ServerRecord
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatal(err)
		}
		if r.ID == ipintel.Signal {
			raw = r.Raw
		}
	}
	// The primary connection is the first one; the second carries the recorded lookup.
	if raw == nil || raw["connId"] != a || raw["asn"] != nil {
		t.Fatalf("net.ip.intel raw = %v", raw)
	}
	conns := raw["connections"].([]any)
	second, _ := conns[1].(map[string]any)
	if len(conns) != 2 || second["connId"] != b || second["asn"] != float64(64496) || second["tor"] != true || second["proxy"] != nil {
		t.Errorf("net.ip.intel connections = %v", conns)
	}
}

func TestFollowUpNonce(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	h.openConn(0x0a0a)
	sess := h.session()
	first := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	status, resp, raw := h.collect(first, nil)
	if status != http.StatusOK || resp.Nonce == "" || resp.Nonce == sess.Nonce {
		t.Fatalf("stored answer = %d %s", status, raw)
	}
	// A repeated send from the cookie holder gets the same follow-up nonce; without the cookie (a
	// copy of the bundle resent) it gets none.
	if status, dup, raw := h.collect(first, h.cookie(sess.SID)); status != http.StatusOK || dup.Status != "duplicate" || dup.Nonce != resp.Nonce {
		t.Fatalf("duplicate answer = %d %s", status, raw)
	}
	if status, dup, raw := h.collect(first, nil); status != http.StatusOK || dup.Status != "duplicate" || dup.Nonce != "" {
		t.Fatalf("duplicate answer without the cookie = %d %s", status, raw)
	}
	// The follow-up nonce is issued to the session: the next payload of the page uses it.
	second := payload(sess.SID, resp.Nonce, payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}})
	status, resp2, raw := h.collect(second, nil)
	if status != http.StatusOK || resp2.Segment != 2 || resp2.Nonce == "" || resp2.Nonce == resp.Nonce {
		t.Fatalf("follow-up payload = %d %s", status, raw)
	}
	// The bundle lists the nonces its payloads used, not the unused follow-up nonce.
	files := map[string]contract.FileEntry{}
	for _, f := range h.manifest(sess.SID).Files {
		files[f.Path] = f
	}
	lines, _ := h.st.Blobs().Get(ctx, files["network/signals.jsonl"].SHA256)
	found := false
	for _, l := range strings.Split(strings.TrimSpace(string(lines)), string(rune(10))) {
		var r ServerRecord
		json.Unmarshal([]byte(l), &r)
		if r.ID != "storage.session-correlation" {
			continue
		}
		found = true
		want := []string{sess.Nonce, resp.Nonce}
		slices.Sort(want)
		got, _ := json.Marshal(r.Raw["nonces"])
		if wantJSON, _ := json.Marshal(want); string(got) != string(wantJSON) {
			t.Errorf("session-correlation nonces = %s, want %s", got, wantJSON)
		}
	}
	if !found {
		t.Error("no storage.session-correlation record")
	}
}

func TestConnEndpoint(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	r := h.do(http.MethodGet, "/conn", nil, nil)
	if r.status != http.StatusOK {
		t.Fatalf("GET /conn = %d %s", r.status, r.body)
	}
	var d ConnDerived
	r.decode(t, &d)
	if d.TLS == nil || d.TLS.ClientHello.RecordVersion != 0x0301 || d.HTTP2 == nil || d.TCP == nil || d.TCP.SYNCount != 1 {
		t.Errorf("derived = %s", r.body)
	}
	if v := d.Fingerprints["ja4"].Value; v == nil || *v != "t13d1516h2_8daaf6152771_e5627efa2ab1" {
		t.Errorf("ja4 = %+v", d.Fingerprints["ja4"])
	}
	h.connID = ""
	if r := h.do(http.MethodGet, "/conn", nil, nil); r.status != http.StatusNotFound {
		t.Errorf("GET /conn without a connection = %d", r.status)
	}
}

func TestCORS(t *testing.T) {
	h := newHarness(t, func(c *Config) { c.AllowedOrigins = []string{"https://demo.example"} })
	r := h.do(http.MethodOptions, "/collect", nil, map[string]string{"Origin": "https://demo.example", "Access-Control-Request-Method": "POST"})
	if r.status != http.StatusNoContent || r.header.Get("Access-Control-Allow-Origin") != "https://demo.example" || r.header.Get("Access-Control-Allow-Credentials") != "true" {
		t.Errorf("preflight = %d %v", r.status, r.header)
	}
	r = h.do(http.MethodOptions, "/collect", nil, map[string]string{"Origin": "https://evil.example"})
	if r.header.Get("Access-Control-Allow-Origin") != "" {
		t.Errorf("unlisted origin allowed")
	}
}

// The collection endpoints' cross-origin rule (docs/specs/server-api.md, "Cross-origin
// requests"): the preflight allows what the SDK sends, an answer to a listed origin exposes
// Retry-After, and no endpoint asks for a JSON content type.
func TestCollectionCORS(t *testing.T) {
	const origin, other = "https://demo.example", "https://evil.example"
	h := newHarness(t, func(c *Config) {
		c.AllowedOrigins = []string{origin}
		c.Rates = DefaultRates()
		c.Rates.SessionPerPrefix = 1
	})
	h.openConn(0x0a0a)
	for _, path := range []string{"/session", "/plan", "/collect", "/blobs/" + store.Digest(nil)} {
		r := h.do(http.MethodOptions, path, nil, map[string]string{"Origin": origin, "Access-Control-Request-Method": "POST"})
		for name, want := range map[string]string{
			"Access-Control-Allow-Origin":      origin,
			"Access-Control-Allow-Credentials": "true",
			"Access-Control-Allow-Headers":     "Content-Type, Content-Encoding, Nunchi-Sid, Nunchi-Nonce",
			"Vary":                             "Origin",
		} {
			if got := r.header.Get(name); r.status != http.StatusNoContent || got != want {
				t.Errorf("preflight of %s = %d, %s %q", path, r.status, name, got)
			}
		}
	}
	sess := h.session() // the one session a minute that the rate allows
	for from, exposed := range map[string]string{origin: "Retry-After", "": ""} {
		r := h.do(http.MethodPost, "/session", nil, map[string]string{"Origin": from})
		if r.status != http.StatusTooManyRequests || r.header.Get("Retry-After") == "" || r.header.Get("Access-Control-Expose-Headers") != exposed {
			t.Errorf("429 to %q = %d %v", from, r.status, r.header)
		}
	}
	if r := h.do(http.MethodPost, "/collect", nil, map[string]string{"Origin": other}); r.header.Get("Access-Control-Allow-Origin")+r.header.Get("Access-Control-Expose-Headers") != "" {
		t.Errorf("an answer to %s = %v", other, r.header)
	}
	body := payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}})
	r := h.do(http.MethodPost, "/collect", body, map[string]string{"Origin": origin, "Content-Type": "text/plain"})
	if r.status != http.StatusOK || r.header.Get("Access-Control-Allow-Origin") != origin {
		t.Errorf("a text/plain payload, as sendBeacon may send it = %d %s", r.status, r.body)
	}
}

// TestReplayMode rebuilds a bundle from replayed payloads: stored sid and nonce, original
// receivedAt, loopback clients only, and only when the server runs in replay mode.
func TestReplayMode(t *testing.T) {
	received := "2026-11-30T08:00:00.250Z"
	replayed := func(h *harness, remote string, body []byte) reply {
		req := httptest.NewRequest(http.MethodPost, "/collect", bytes.NewReader(body))
		req.RemoteAddr, req.Host = remote, "127.0.0.1:18080" // the replay harness names the loopback server
		req.Header.Set(ReplayHeader, "1")
		req.Header.Set(ReceivedAtHeader, received)
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return reply{status: rec.Code, body: rec.Body.Bytes()}
	}
	body := payload("s_stored_session_01", "n_stored_nonce_0001", payloadOpts{payloadID: uuid(7), signals: []string{"env.navigator"}})

	off := newHarness(t, nil)
	if r := replayed(off, "127.0.0.1:40000", body); r.status != http.StatusForbidden {
		t.Errorf("replay without replay mode = %d %s", r.status, r.body)
	}
	on := newHarness(t, func(c *Config) { c.ReplayMode = true })
	if r := replayed(on, "192.0.2.10:40000", body); r.status != http.StatusForbidden {
		t.Errorf("replay from a non-loopback client = %d %s", r.status, r.body)
	}
	if r := replayed(on, "127.0.0.1:40000", body); r.status != http.StatusOK || strings.Contains(string(r.body), "nonce") {
		t.Fatalf("replay = %d %s", r.status, r.body)
	}
	if r := replayed(on, "[::1]:40000", body); r.status != http.StatusOK || !strings.Contains(string(r.body), "duplicate") {
		t.Errorf("repeated replay = %d %s", r.status, r.body)
	}
	m := on.manifest("s_stored_session_01")
	if m.CreatedAt != received || len(m.Segments) != 1 || m.Segments[0].ReceivedAt != received {
		t.Errorf("replayed manifest times: createdAt %s, segments %+v", m.CreatedAt, m.Segments)
	}
	// Live requests still need an issued nonce in replay mode.
	if status, _, _ := on.collect(payload("s_stored_session_01", "n_stored_nonce_0002", payloadOpts{payloadID: uuid(8)}), nil); status != http.StatusForbidden {
		t.Errorf("live payload with an unissued nonce in replay mode = %d", status)
	}
}

func TestIJSONBoundaries(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	sess := h.session()
	// Client text that Go would decode differently from JavaScript is refused, not replaced.
	good := string(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), signals: []string{"env.navigator"}}))
	for name, body := range map[string]string{
		"lone surrogate": strings.Replace(good, `Mozilla/5.0 <x>`, `Mozilla/5.0 \ud800`, 1),
		"invalid UTF-8":  strings.Replace(good, `Mozilla/5.0 <x>`, "Mozilla/5.0 \xff", 1),
	} {
		if body == good {
			t.Fatalf("%s: the payload fixture changed", name)
		}
		if status, _, raw := h.collect([]byte(body), nil); status != http.StatusBadRequest || !strings.Contains(string(raw), "I-JSON") {
			t.Errorf("%s: POST /collect = %d %s", name, status, raw)
		}
	}
	// Observations are I-JSON as well: they go into the bundle.
	id := h.openConn(0x0a0a)
	if err := h.st.ObserveConn(ctx, id, store.Observation{Kind: "dns", Data: json.RawMessage(`{"name":"\ud800"}`)}); err == nil {
		t.Error("an observation with a lone surrogate was stored")
	}
	// Bytes from the wire never stop a bundle: a Latin-1 header value becomes U+FFFD in the view.
	h.capture(id, store.CaptureHTTP1Request, []byte("GET /caf\xe9 HTTP/1.1\r\nHost: lab.example\r\nX-Name: Andr\xe9\r\n\r\n"), nil)
	_ = h.st.BindConn(ctx, id, sess.SID)
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatalf("rebuild with a Latin-1 header: %v", err)
	}
	files := map[string]contract.FileEntry{}
	for _, f := range h.manifest(sess.SID).Files {
		files[f.Path] = f
	}
	lines, _ := h.st.Blobs().Get(ctx, files["network/signals.jsonl"].SHA256)
	if !strings.Contains(string(lines), "Andr\uFFFD") || !strings.Contains(string(lines), "/caf\uFFFD") {
		t.Errorf("header view = %s", lines)
	}
}

func TestJA4QuicInNetworkDerived(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	tcp := h.openConn(0x0a0a)
	sess := h.session()
	h.now = h.now.Add(time.Second)
	quic := store.NewID("c")
	if err := h.st.OpenConn(ctx, store.Conn{ID: quic, Transport: "quic", Listener: "quic", Local: "198.51.100.1:443", Remote: "192.0.2.10:51001", AcceptedAt: h.now}); err != nil {
		t.Fatal(err)
	}
	h.capture(quic, store.CaptureTLSClientHello, tlstest.ChromeLike(0x0a0a, 0x1a1a, nil).Message(), nil)
	for _, id := range []string{tcp, quic} {
		_ = h.st.BindConn(ctx, id, sess.SID)
	}
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}
	m := h.manifest(sess.SID)
	f, _ := fileEntry(m, NetworkDerivedPath)
	data, _ := h.st.Blobs().Get(ctx, f.SHA256)
	var doc struct {
		Algorithms map[string]string `json:"algorithms"`
		Values     map[string]string `json:"values"`
	}
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(doc.Values["ja4Quic"], "q13") || !strings.HasPrefix(doc.Values["ja4"], "t13") || doc.Algorithms["ja4Quic"] != "ja4-v1" {
		t.Errorf("derived/network.json = %s", data)
	}
	if m.Algorithms["ja4Quic"] != "ja4-v1" {
		t.Errorf("manifest algorithms = %v", m.Algorithms)
	}
}
