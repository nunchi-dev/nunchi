package ingest

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/match"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

const demoOrigin = "https://demo.example"

func demoHarness(t *testing.T) *harness {
	return newHarness(t, func(c *Config) {
		c.Origin, c.Env, c.AllowedOrigins = "visitor", nil, []string{demoOrigin}
		c.IPAttribution = []Attribution{{Text: "IP Geolocation by DB-IP", URL: "https://db-ip.com", License: "CC-BY-4.0"}}
	})
}

// demoCall sends a demo request as the demo page does: with the session cookie and, for state
// changes, the demo's Origin and a JSON body.
func (h *harness) demoCall(method, path, sid, body string) *httptest.ResponseRecorder {
	h.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if sid != "" {
		req.Header.Set("Cookie", "nunchi_sid="+h.tokens[sid])
	}
	if method != http.MethodGet {
		req.Header.Set("Origin", demoOrigin)
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

// demoCallVisitor is demoCall with the visitor cookie as well (vid is its token; "" for none).
func (h *harness) demoCallVisitor(method, path, sid, vid, body string) *httptest.ResponseRecorder {
	h.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	var cookies []string
	if sid != "" {
		cookies = append(cookies, "nunchi_sid="+h.tokens[sid])
	}
	if vid != "" {
		cookies = append(cookies, FirstPartyCookie+"="+vid)
	}
	if len(cookies) > 0 {
		req.Header.Set("Cookie", strings.Join(cookies, "; "))
	}
	if method != http.MethodGet {
		req.Header.Set("Origin", demoOrigin)
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

func record(id string, raw any) map[string]any {
	return map[string]any{"id": id, "v": 1, "ctx": "window", "ok": true, "err": nil, "ms": 1, "raw": raw}
}

// browserRecords are client records in the shapes W1 and W2 write (W9 contract §2).
func browserRecords() []map[string]any {
	audio := record("audio.offline.compressor", map[string]any{"sumAbs": 124.04347657808103, "sampleRate": 44100, "length": 5000,
		"pcmSha256": strings.Repeat("ab", 32)})
	audio["stableAcrossRuns"] = true
	return []map[string]any{
		record("env.navigator", map[string]any{"userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
			"platform": "Win32", "languages": []any{"en-US", "en"}}),
		record("env.uach", map[string]any{"brands": []any{
			map[string]any{"brand": "Not A(Brand", "version": "24"}, map[string]any{"brand": "Chromium", "version": "143"},
			map[string]any{"brand": "Google Chrome", "version": "143"}}, "mobile": false, "platform": "Windows"}),
		record("env.intl", map[string]any{"timeZone": "Asia/Seoul", "locale": "en-US"}),
		record("env.screen", map[string]any{"width": 1920, "height": 1080, "availWidth": 1920, "availHeight": 1040, "devicePixelRatio": 1.25}),
		record("env.hardware", map[string]any{"hardwareConcurrency": 8, "deviceMemory": 8}),
		record("render.fonts", map[string]any{"probeSets": map[string]any{"fpjs-52": map[string]any{
			"baseline": map[string]any{"monospace": []any{575, 54}, "sans-serif": []any{633, 54}, "serif": []any{577, 54}},
			"fonts": map[string]any{
				"Consolas":  []any{[]any{575, 54}, []any{520, 54}, []any{520, 54}}, // differs from two bases: installed
				"Helvetica": []any{[]any{575, 54}, []any{633, 54}, []any{577, 54}}, // the bases themselves: absent
			}}}}),
		record("render.webgl-params", map[string]any{"vendor": "WebKit", "renderer": "WebKit WebGL", "unmaskedVendor": "Google Inc. (NVIDIA)",
			"unmaskedRenderer": "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)"}),
		record("render.webgpu", map[string]any{"adapters": []any{map[string]any{"info": map[string]any{"vendor": "nvidia", "architecture": "ampere"}}}}),
		record("render.canvas2d", map[string]any{"variants": []any{
			map[string]any{"name": "fpjs-text", "pngSha256": strings.Repeat("cd", 32)},
			map[string]any{"name": "thumbmark", "rgbaSha256": strings.Repeat("ef", 32)}}, "knownAnswerDeviation": 0}),
		audio,
		record("css.system-colors", map[string]any{"light": map[string]any{"Canvas": "rgb(255, 255, 255)", "AccentColor": nil, "ButtonText": "rgb(0, 0, 0)"},
			"dark": map[string]any{"Canvas": "rgb(18, 18, 18)"}}),
		record("media.ice", map[string]any{"iceServers": []any{}, "candidates": []any{
			map[string]any{"type": "host", "address": "5f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f.local"},
			map[string]any{"type": "srflx", "address": "203.0.113.9"}}, "endOfCandidates": 1, "gatheringComplete": true}),
	}
}

func payloadWith(sid, nonce, payloadID string, records []map[string]any) []byte {
	envJSON, _ := json.Marshal(exampleEnv)
	digest, _ := EnvDigest(envJSON)
	data, _ := canonjson.Marshal(map[string]any{
		"payloadVersion": 1, "sid": sid, "nonce": nonce, "payloadId": payloadID, "attempt": 1, "mode": "full",
		"envDigest": digest, "sdk": map[string]string{"version": "0.0.0", "buildHash": "dev"},
		"registryVersion": contract.RegistryVersion, "consentLevel": "T1", "startedAt": "2026-12-02T09:00:00.000Z",
		"signals": records, "page": map[string]string{"origin": demoOrigin, "path": "/"},
	})
	return data
}

// visitBrowser opens a TLS connection, a session and a payload with browser records, records the
// IP lookup and a DNS probe, and returns the session id.
func (h *harness) visitBrowser(n int) string {
	h.t.Helper()
	return h.visitWith(n, browserRecords())
}

// visitWith is visitBrowser with the given client records.
func (h *harness) visitWith(n int, records []map[string]any) string {
	h.t.Helper()
	ctx := context.Background()
	conn := h.openConn(0x0a0a)
	sess := h.session()
	lookup := ipintel.Basic(netip.MustParseAddr("192.0.2.10"))
	asn, org, country, hosting := uint32(64496), "Example Broadband", "KR", false
	lookup.ASN, lookup.ASOrg, lookup.Country, lookup.Hosting = &asn, &org, &country, &hosting
	data, _ := json.Marshal(lookup)
	_ = h.st.ObserveConn(ctx, conn, store.Observation{Kind: ipintel.Kind, Signal: ipintel.Signal, Data: data})
	_ = h.st.ObserveNonce(ctx, sess.Nonce, store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver",
		Data: json.RawMessage(`{"type":"query","instance":"lab-1","seq":1,"resolver":"192.0.2.53:41000","qname":"n1.probe.example","edns":{"version":0,"options":[{"code":8,"data":"00011800c63364","ecs":{"address":"198.51.100.0","sourcePrefix":24}}]}}`)})
	if status, _, raw := h.collect(payloadWith(sess.SID, sess.Nonce, uuid(n), records), nil); status != http.StatusOK {
		h.t.Fatalf("collect = %d %s", status, raw)
	}
	return sess.SID
}

// analyse uploads analysis documents for the session's current bundle, with the given layer values
// and #43's example verdicts, uniqueness and adapters.
func (h *harness) analyse(sid string, layers map[string]string, signals map[string]string) {
	h.t.Helper()
	h.analyseSuite(sid, layers, signals, false, "per-site")
}

// analyseSuite is analyse; with signalHash, the signals are hashed as signal-hash-v1 does, under
// their own normalisations, which gives match-v0 the canvas and audio hashes. noise is the canvas
// noise verdict.
func (h *harness) analyseSuite(sid string, layers map[string]string, signals map[string]string, signalHash bool, noise string) {
	h.t.Helper()
	example := exampleReport(h.t)
	fpLayers := map[string]any{}
	for name, value := range layers {
		algo := map[string]string{"browserFP": "browser-fp-v1", "deviceFP": "device-fp-v1", "networkFP": "network-fp-v1"}[name]
		fpLayers[name] = map[string]any{"algo": algo, "complete": true, "components": map[string]any{}, "missing": []any{}, "value": value}
	}
	fpSignals := map[string]any{}
	algorithms := map[string]any{"browserFP": "browser-fp-v1"}
	for id, hash := range signals {
		norm := "norm-generic-v1"
		if signalHash {
			norm = "norm-" + id + "-v1"
		}
		fpSignals[id] = map[string]any{"window": map[string]any{"hash": hash, "norm": norm, "ok": true, "v": 1}}
	}
	if signalHash {
		algorithms["signalHash"] = match.SignalHash
	}
	var clientAndModels []any
	for _, a := range example["adapters"].([]any) {
		if a.(map[string]any)["layer"] != "network" {
			clientAndModels = append(clientAndModels, a)
		}
	}
	parts := map[string][]byte{
		DerivedFingerprintsPath: line(h.t, map[string]any{
			"algorithms": algorithms, "derivedVersion": 1, "layers": fpLayers, "signals": fpSignals,
			"derived":   map[string]any{"render.canvas2d": map[string]any{"noiseVerdict": map[string]any{"algo": "canvas-noise-v1", "value": noise}}},
			"sessionId": sid, "suite": "derive-v2",
		}),
		DerivedAnomaliesPath: line(h.t, map[string]any{
			"algorithms": map[string]any{"verdicts": "verdicts-v1"}, "derivedVersion": 1, "results": []any{},
			"sessionId": sid, "suite": "derive-v2", "summary": map[string]any{}, "verdicts": example["verdicts"],
		}),
		DerivedAdaptersPath: line(h.t, map[string]any{
			"adapters": clientAndModels, "algorithms": map[string]any{}, "derivedVersion": 1, "sessionId": sid, "suite": "derive-v2",
		}),
		IndexUniquenessPath: line(h.t, example["uniqueness"]),
	}
	digest, _, _ := h.st.BundleOf(context.Background(), sid)
	body, ctype := multipartBody(h.t, parts)
	if rec := adminCall(h.t, h.svc.AdminHandler("", false), http.MethodPut, "/admin/v1/bundles/"+sid+"/derived?basedOn="+digest, body, ctype); rec.Code != http.StatusOK {
		h.t.Fatalf("analysis upload = %d %s", rec.Code, rec.Body)
	}
}

func exampleReport(t *testing.T) map[string]any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(repoRoot, "schemas", "examples", "visitor-report.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(data, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func (h *harness) report(sid string) map[string]any {
	h.t.Helper()
	rec := h.demoCall(http.MethodGet, "/v1/report", sid, "")
	if rec.Code != http.StatusOK {
		h.t.Fatalf("GET /v1/report = %d %s", rec.Code, rec.Body)
	}
	if err := h.svc.Validator().Validate(SchemaVisitorReport, rec.Body.Bytes()); err != nil {
		h.t.Fatalf("the report violates schemas/visitor-report.schema.json (#43): %v\n%s", err, rec.Body)
	}
	var doc map[string]any
	json.Unmarshal(rec.Body.Bytes(), &doc)
	return doc
}

func at(doc map[string]any, path ...string) any {
	var v any = doc
	for _, p := range path {
		m, _ := v.(map[string]any)
		v = m[p]
	}
	return v
}

func TestVisitorReport(t *testing.T) {
	h := demoHarness(t)
	sid := h.visitBrowser(1)

	doc := h.report(sid)
	for path, want := range map[string]any{
		"network/ip/value/address":               "192.0.2.10",
		"network/ip/value/connection":            "unknown",
		"network/ip/value/country":               "KR",
		"network/tls/value/ja4":                  "t13d1516h2_8daaf6152771_e5627efa2ab1",
		"network/tls/value/version":              "TLS 1.3",
		"network/http2/value/akamai":             "1:65536;2:0;4:6291456;6:262144|15663105|0|m,a,s,p",
		"network/tcp/value/initialTtl":           float64(64),
		"network/dns/value/resolver":             "192.0.2.53",
		"network/dns/value/ecsSubnet":            "198.51.100.0/24",
		"network/webrtc/value/publicIp":          "203.0.113.9",
		"network/webrtc/value/matchesHttpIp":     false,
		"network/webrtc/value/localCandidates":   "mdns",
		"browser/environment/value/browser":      "Chrome 143",
		"browser/environment/value/os":           "windows",
		"browser/environment/value/timeZone":     "Asia/Seoul",
		"browser/environment/value/deviceMemory": float64(8),
		"browser/fonts/value/tested":             float64(2),
		"browser/gpu/value/renderer":             "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
		"browser/gpu/value/software":             false,
		"browser/canvas/value/variants":          float64(2),
		"browser/canvas/value/noise":             "unknown",
		"browser/audio/value/stableAcrossRuns":   true,
		"browser/systemColors/value/tested":      float64(3),
		"storage/stored":                         true,
		"storage/contributing":                   false,
		"storage/retainUntil":                    formatTime(time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)),
		"sessionId":                              sid,
		"consentLevel":                           "T1",
	} {
		if got := at(doc, strings.Split(path, "/")...); got != want {
			t.Errorf("%s = %v, want %v", path, got, want)
		}
	}
	if fonts, _ := at(doc, "browser", "fonts", "value", "detected").([]any); len(fonts) != 1 || fonts[0] != "Consolas" {
		t.Errorf("detected fonts = %v", fonts)
	}
	if attr, _ := at(doc, "network", "ip", "value", "attribution").([]any); len(attr) != 1 {
		t.Errorf("attribution = %v", attr)
	}
	for _, layer := range []string{"verdicts", "uniqueness", "adapters"} {
		if doc[layer] != nil {
			t.Errorf("%s before analysis = %v", layer, doc[layer])
		}
	}
	if doc["analysis"] != "none" {
		t.Errorf("analysis before there is one = %v", doc["analysis"])
	}

	// After analysis: the W5 layers, the canvas noise derivation, and adapters in report order.
	h.analyse(sid, map[string]string{"browserFP": "b1", "deviceFP": "d1", "networkFP": "n1"}, map[string]string{"env.navigator": "h1"})
	doc = h.report(sid)
	if doc["verdicts"] == nil || doc["uniqueness"] == nil || at(doc, "algorithms", "verdicts") != "verdicts-v1" || at(doc, "browser", "canvas", "value", "noise") != "per-site" {
		t.Fatalf("analysis layers = %v %v %v", doc["verdicts"] != nil, doc["uniqueness"] != nil, doc["algorithms"])
	}
	if doc["analysis"] != "current" {
		t.Errorf("analysis of all there is = %v", doc["analysis"])
	}
	adapters := doc["adapters"].([]any)
	var layers []string
	for _, a := range adapters {
		layers = append(layers, a.(map[string]any)["layer"].(string))
	}
	first := func(layer string) int {
		for i, l := range layers {
			if l == layer {
				return i
			}
		}
		return -1
	}
	if first("client") < 0 || first("network") < first("client") || first("model") < first("network") ||
		adapters[first("network")].(map[string]any)["id"] != "ja4-v1" {
		t.Errorf("adapter order = %v", layers)
	}

	// New evidence retires the analysis; its layers stay until the next one (never back to null),
	// and the report says that they are of the one before.
	if status, _, raw := h.collect(payloadWith(sid, h.nonce(sid), uuid(2), browserRecords()), nil); status != http.StatusOK {
		t.Fatalf("second collect = %d %s", status, raw)
	}
	if doc = h.report(sid); doc["verdicts"] == nil || doc["adapters"] == nil {
		t.Error("a layer returned to null after new evidence")
	}
	if doc["analysis"] != "previous" {
		t.Errorf("analysis after new evidence = %v", doc["analysis"])
	}
	h.analyse(sid, map[string]string{"browserFP": "b2", "deviceFP": "d1", "networkFP": "n1"}, map[string]string{"env.navigator": "h2"})
	if doc = h.report(sid); doc["analysis"] != "current" {
		t.Errorf("analysis after the next one = %v", doc["analysis"])
	}
}

// An analysis that is handed in while the visit has evidence that no bundle holds yet, such as the
// connection of a reload, which the sweep seals: it is one of earlier evidence at once, and the
// worker's next one is the current one.
func TestAnalysisBeforeUnsealedEvidence(t *testing.T) {
	h := demoHarness(t)
	sid := h.visitBrowser(1)
	for _, grease := range []uint16{0x1a1a, 0x2a2a} {
		h.openConn(grease)
		if r := h.do(http.MethodPost, "/session", nil, h.cookie(sid)); r.status != http.StatusOK {
			t.Fatalf("POST /session = %d %s", r.status, r.body)
		}
		layers := map[string]string{"browserFP": "b1", "deviceFP": "d1", "networkFP": "n1"}
		for _, want := range []string{"previous", "current"} {
			h.analyse(sid, layers, map[string]string{"env.navigator": "h1"})
			if got := h.report(sid)["analysis"]; got != want {
				t.Errorf("connection %x: analysis = %v, want %s", grease, got, want)
			}
		}
	}
}

func TestNetworkLayerBeforeAnyPayload(t *testing.T) {
	h := demoHarness(t)
	h.openConn(0x0a0a)
	sess := h.session() // a page that has not run the SDK yet
	doc := h.report(sess.SID)
	if doc["network"] == nil || at(doc, "network", "ip", "value", "address") != "192.0.2.10" ||
		at(doc, "network", "tls", "status") != "ok" || doc["evidence"] == nil {
		t.Fatalf("network layer before any payload = %v (evidence %v)", doc["network"], doc["evidence"])
	}
	if attr, _ := at(doc, "network", "ip", "value", "attribution").([]any); len(attr) != 1 {
		t.Errorf("attribution = %v", attr)
	}
	if doc["browser"] != nil || at(doc, "storage", "stored") != true {
		t.Errorf("browser %v, storage %v", doc["browser"], doc["storage"])
	}
	if got := at(doc, "network", "webrtc", "detail"); got != "The browser has not reported ICE candidates yet." {
		t.Errorf("webrtc detail = %v", got)
	}
}

func TestDemoCrossOrigin(t *testing.T) {
	h := demoHarness(t)
	sid := h.visitBrowser(1)
	send := func(method, path, origin, ctype, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Cookie", "nunchi_sid="+h.tokens[sid])
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if ctype != "" {
			req.Header.Set("Content-Type", ctype)
		}
		rec := httptest.NewRecorder()
		h.mux.ServeHTTP(rec, req)
		return rec
	}
	body := `{"contribute":true}`
	for name, c := range map[string]struct {
		origin, ctype string
		status        int
	}{
		"no origin":      {"", "application/json", http.StatusForbidden},
		"foreign origin": {"https://evil.example", "application/json", http.StatusForbidden},
		"form content":   {demoOrigin, "text/plain", http.StatusUnsupportedMediaType},
		"the demo, JSON": {demoOrigin, "application/json; charset=utf-8", http.StatusOK},
	} {
		if rec := send(http.MethodPut, "/v1/report/contribution", c.origin, c.ctype, body); rec.Code != c.status {
			t.Errorf("%s: %d %s, want %d", name, rec.Code, rec.Body, c.status)
		}
	}
	rec := send(http.MethodGet, "/v1/report", demoOrigin, "", "")
	h2 := rec.Header()
	if h2.Get("Access-Control-Allow-Origin") != demoOrigin || h2.Get("Access-Control-Allow-Credentials") != "true" || h2.Get("Access-Control-Expose-Headers") != "Retry-After" ||
		h2.Get("Vary") != "Origin" || h2.Get("Cache-Control") != "no-store" || h2.Get("X-Content-Type-Options") != "nosniff" ||
		!strings.HasPrefix(h2.Get("Content-Security-Policy"), "default-src 'none'") || h2.Get("Content-Type") != "application/json; charset=utf-8" {
		t.Errorf("report headers = %v", h2)
	}
	if rec := send(http.MethodGet, "/v1/report", "https://evil.example", "", ""); rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Error("a foreign origin got CORS headers")
	}
	if rec := send(http.MethodOptions, "/v1/report", demoOrigin, "", ""); rec.Code != http.StatusNoContent ||
		rec.Header().Get("Access-Control-Allow-Methods") != "GET, PUT, POST, DELETE" || rec.Header().Get("Access-Control-Max-Age") != "600" {
		t.Errorf("preflight = %d %v", rec.Code, rec.Header())
	}
	if rec := send(http.MethodOptions, "/v1/stats", demoOrigin, "", ""); rec.Header().Get("Access-Control-Allow-Methods") != "" {
		t.Error("the public listener answered a preflight for an operator endpoint")
	}
	if rec := send(http.MethodGet, "/v1/stats", demoOrigin, "", ""); rec.Code == http.StatusOK {
		t.Error("the public listener serves operator statistics")
	}
}

func TestContributionAndDelete(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	sid := h.visitBrowser(1)
	start := time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)

	for _, bad := range []string{`{}`, `{"contribute":"yes"}`, `{"contribute":true,"more":1}`, `[]`} {
		if rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, bad); rec.Code != http.StatusBadRequest {
			t.Errorf("body %s = %d", bad, rec.Code)
		}
	}
	rec := h.demoCall(http.MethodPut, "/v1/report/contribution", sid, `{"contribute":true}`)
	var state map[string]any
	json.Unmarshal(rec.Body.Bytes(), &state)
	if rec.Code != http.StatusOK || state["contributing"] != true || state["retainUntil"] != formatTime(start.Add(30*24*time.Hour)) {
		t.Fatalf("opt-in = %d %s", rec.Code, rec.Body)
	}
	if c := rec.Result().Cookies(); len(c) != 1 || c[0].Name != FirstPartyCookie || c[0].MaxAge != 30*24*3600 || !c[0].HttpOnly {
		t.Errorf("first-party cookie = %+v", c)
	}
	if got := h.manifest(sid).RetainUntil; got != formatTime(start.Add(30*24*time.Hour)) {
		t.Errorf("the bundle was not resealed with the new retention: %s", got)
	}
	// The visitor cookie comes back on the next page load: storage.persistence-audit's
	// firstPartyId is derived from it, and the cookie's secret value enters no bundle file.
	vid := rec.Result().Cookies()[0].Value
	if !visitorTokenRE.MatchString(vid) {
		t.Fatalf("visitor cookie = %q", vid)
	}
	h.do(http.MethodPost, "/session", nil, map[string]string{"Cookie": "nunchi_sid=" + h.tokens[sid] + "; " + FirstPartyCookie + "=" + vid})
	if _, err := h.svc.RebuildBundle(ctx, sid); err != nil {
		t.Fatal(err)
	}
	signalsFile, _ := fileEntry(h.manifest(sid), "network/signals.jsonl")
	lines, _ := h.st.Blobs().Get(ctx, signalsFile.SHA256)
	if !strings.Contains(string(lines), `"id":"storage.persistence-audit"`) || !strings.Contains(string(lines), `"firstPartyId":"`+visitorID(vid)+`"`) {
		t.Errorf("no firstPartyId record in network/signals.jsonl")
	}
	if strings.Contains(h.bundleText(sid), vid[2:]) {
		t.Errorf("the visitor cookie's value is in the bundle")
	}
	items, _, _ := h.st.Feed(ctx, "", 1000)
	var contribution *store.FeedItem
	for i := range items {
		if items[i].Type == store.FeedContribution {
			contribution = &items[i]
		}
	}
	if contribution == nil || !contribution.Contributes || contribution.Manifest == nil {
		t.Errorf("contribution feed item = %+v", contribution)
	}

	rec = h.demoCallVisitor(http.MethodPut, "/v1/report/contribution", sid, vid, `{"contribute":false}`)
	json.Unmarshal(rec.Body.Bytes(), &state)
	if state["contributing"] != false || state["retainUntil"] != formatTime(start.Add(time.Hour)) {
		t.Errorf("opt-out = %s", rec.Body)
	}
	if c := rec.Result().Cookies(); len(c) != 1 || c[0].MaxAge >= 0 {
		t.Errorf("the first-party cookie was not removed: %+v", c)
	}

	for i := 0; i < 2; i++ { // deleting twice gives the same answer
		rec = h.demoCall(http.MethodDelete, "/v1/report", sid, "")
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"stored":false`) {
			t.Fatalf("DELETE #%d = %d %s", i+1, rec.Code, rec.Body)
		}
	}
	if rec := h.demoCall(http.MethodGet, "/v1/report", sid, ""); rec.Code != http.StatusNotFound ||
		!strings.HasPrefix(rec.Header().Get("Content-Type"), "application/problem+json") {
		t.Errorf("report after DELETE = %d %s", rec.Code, rec.Header().Get("Content-Type"))
	}
	if _, ok, _ := h.st.BundleOf(ctx, sid); ok {
		t.Error("DELETE kept the bundle")
	}
}

func TestRevisitTests(t *testing.T) {
	h := demoHarness(t)
	first := h.visitBrowser(1)
	if rec := h.demoCall(http.MethodPost, "/v1/revisit-tests", first, `{}`); rec.Code != http.StatusConflict {
		t.Fatalf("test before the fingerprint = %d %s", rec.Code, rec.Body)
	}
	h.analyse(first, map[string]string{"browserFP": "b1", "deviceFP": "d1", "networkFP": "n1"},
		map[string]string{"env.navigator": "h1", "render.canvas2d": "c1", "env.screen": "s1"})
	rec := h.demoCall(http.MethodPost, "/v1/revisit-tests", first, `{}`)
	var test map[string]any
	json.Unmarshal(rec.Body.Bytes(), &test)
	id, _ := test["testId"].(string)
	if rec.Code != http.StatusCreated || !revisitIDRE.MatchString(id) || test["expiresAt"] != formatTime(h.now.Add(15*time.Minute)) {
		t.Fatalf("POST /v1/revisit-tests = %d %s", rec.Code, rec.Body)
	}
	if doc := h.report(first); at(doc, "storage", "revisitTest", "testId") != id {
		t.Errorf("storage state = %v", doc["storage"])
	}

	// A private window: canvas noise changes the browser layer, the device layer stays.
	h.now = h.now.Add(2 * time.Minute)
	second := h.visitBrowser(2)
	h.analyse(second, map[string]string{"browserFP": "b2", "deviceFP": "d1", "networkFP": "n1"},
		map[string]string{"env.navigator": "h1", "render.canvas2d": "c2", "env.screen": "s1"})
	rec = h.demoCall(http.MethodGet, "/v1/revisit-tests/"+id+"/result", second, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("result = %d %s", rec.Code, rec.Body)
	}
	var result map[string]any
	json.Unmarshal(rec.Body.Bytes(), &result)
	for path, want := range map[string]any{
		"outcome": "probable-link", "algorithm": "revisit-layers-v1", "layers/browserFP": "different", "layers/deviceFP": "same",
		"layers/networkFP": "same", "changed/storageCleared": true, "changed/ip": false, "changed/userAgent": false,
		"elapsedSeconds": float64(120), "score": nil, "thresholds": nil,
	} {
		if got := at(result, strings.Split(path, "/")...); got != want {
			t.Errorf("%s = %v, want %v", path, got, want)
		}
	}
	if m, d := result["matchedSignals"].([]any), result["differingSignals"].([]any); len(m) != 2 || m[0] != "env.navigator" || len(d) != 1 || d[0] != "render.canvas2d" {
		t.Errorf("signals = %v / %v", m, d)
	}
	// The same browser again: same visitor, storage kept.
	rec = h.demoCall(http.MethodGet, "/v1/revisit-tests/"+id+"/result", first, "")
	json.Unmarshal(rec.Body.Bytes(), &result)
	if result["outcome"] != "same-visitor" || at(result, "changed", "storageCleared") != false {
		t.Errorf("same session = %s", rec.Body)
	}

	if rec := h.demoCall(http.MethodGet, "/v1/revisit-tests/unknownTestId0/result", second, ""); rec.Code != http.StatusNotFound {
		t.Errorf("unknown test = %d", rec.Code)
	}
	h.now = h.now.Add(16 * time.Minute)
	if rec := h.demoCall(http.MethodGet, "/v1/revisit-tests/"+id+"/result", second, ""); rec.Code != http.StatusGone {
		t.Errorf("expired test = %d %s", rec.Code, rec.Body)
	}
}

func TestReportPollLimit(t *testing.T) {
	h := demoHarness(t)
	sid := h.visitBrowser(1)
	var rec *httptest.ResponseRecorder
	for i := 0; i < 121; i++ {
		rec = h.demoCall(http.MethodGet, "/v1/report", sid, "")
	}
	if rec.Code != http.StatusTooManyRequests || rec.Header().Get("Retry-After") == "" {
		t.Errorf("poll 121 = %d %v", rec.Code, rec.Header())
	}
	if rec := h.demoCall(http.MethodGet, "/v1/report", "", ""); rec.Code != http.StatusNotFound {
		t.Errorf("no cookie = %d", rec.Code)
	}
}
