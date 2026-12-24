package ingest

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

func adminCall(t *testing.T, handler http.Handler, method, target string, body io.Reader, contentType string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, body)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func decodeBody(t *testing.T, rec *httptest.ResponseRecorder, v any) {
	t.Helper()
	if err := json.Unmarshal(rec.Body.Bytes(), v); err != nil {
		t.Fatalf("%d %s: %v", rec.Code, rec.Body, err)
	}
}

func multipartBody(t *testing.T, parts map[string][]byte) (*bytes.Buffer, string) {
	t.Helper()
	var b bytes.Buffer
	mw := multipart.NewWriter(&b)
	names := make([]string, 0, len(parts))
	for name := range parts {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		w, err := mw.CreateFormField(name)
		if err != nil {
			t.Fatal(err)
		}
		w.Write(parts[name])
	}
	mw.Close()
	return &b, mw.FormDataContentType()
}

func line(t *testing.T, v any) []byte {
	t.Helper()
	data, err := canonjson.Line(v)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// analysisParts builds an upload like the analysis worker's for a session.
func analysisParts(t *testing.T, sid string) map[string][]byte {
	anomaly := func(kind, severity, rule string) map[string]any {
		return map[string]any{
			"sessionId": sid, "observedAt": "2026-12-02T09:00:00.000Z", "os": "linux", "browser": "Chrome 143",
			"kind": kind, "ruleId": rule, "finding": "hit", "severity": severity, "signals": []any{"env.navigator"},
			"params": map[string]any{"httpIp": "192.0.2.0/24"}, "summary": "example",
		}
	}
	return map[string][]byte{
		DerivedFingerprintsPath: line(t, map[string]any{
			"algorithms":     map[string]any{"browserFP": "browser-fp-v1", "canonical": "canonical-json-v1"},
			"derivedVersion": 1, "layers": map[string]any{}, "sessionId": sid, "suite": "derive-v2",
		}),
		DerivedAnomaliesPath: line(t, map[string]any{
			"algorithms":     map[string]any{"canonical": "canonical-json-v1", "rules": "rules-v1"},
			"derivedVersion": 1, "results": []any{}, "sessionId": sid, "suite": "derive-v2", "summary": map[string]any{},
		}),
		IndexUniquenessPath: []byte(`{"oneIn":1234}`),
		IndexAnomaliesPath: line(t, []any{
			anomaly("bot", "high", "automation-traces"), anomaly("spoofing", "medium", "ua-vs-platform"), anomaly("privacy", "low", "render-noise"),
		}),
	}
}

type pendingList struct {
	Items []pendingItem `json:"items"`
}

func TestAnalysisHandOff(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	admin := h.svc.AdminHandler("", false)
	h.openConn(0x0a0a)
	sess := h.session()
	p := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: p.PlanID, signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
		t.Fatalf("collect = %d %s", status, raw)
	}
	sealed, _, _ := h.st.BundleOf(ctx, sess.SID)

	// 1. The sealed bundle is pending, with the digest of its analysis inputs.
	var pending pendingList
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending", nil, ""), &pending)
	if len(pending.Items) != 1 || pending.Items[0].SID != sess.SID || pending.Items[0].Manifest != sealed {
		t.Fatalf("pending = %+v", pending)
	}
	inputs, _ := AnalysisInputs(h.manifest(sess.SID))
	if pending.Items[0].Inputs != inputs {
		t.Errorf("pending inputs = %s, want %s", pending.Items[0].Inputs, inputs)
	}

	// 2. The export is the deterministic tar, manifest first.
	rec := adminCall(t, admin, http.MethodGet, "/admin/v1/bundles/"+sess.SID, nil, "")
	if rec.Code != http.StatusOK || rec.Header().Get("Nunchi-Manifest") != sealed || rec.Header().Get("Nunchi-Analysis-Inputs") != inputs {
		t.Fatalf("export = %d %v", rec.Code, rec.Header())
	}
	if hdr, err := tar.NewReader(rec.Body).Next(); err != nil || hdr.Name != "manifest.json" {
		t.Fatalf("tar starts with %v, %v", hdr, err)
	}
	if rec := adminCall(t, admin, http.MethodGet, "/admin/v1/bundles/s_unknown", nil, ""); rec.Code != http.StatusNotFound ||
		!strings.HasPrefix(rec.Header().Get("Content-Type"), "application/problem+json") {
		t.Errorf("unknown bundle = %d %s", rec.Code, rec.Header().Get("Content-Type"))
	}

	// 3. Invalid uploads.
	put := func(basedOn string, parts map[string][]byte) *httptest.ResponseRecorder {
		body, ctype := multipartBody(t, parts)
		return adminCall(t, admin, http.MethodPut, "/admin/v1/bundles/"+sess.SID+"/derived?basedOn="+basedOn, body, ctype)
	}
	good := analysisParts(t, sess.SID)
	with := func(path string, data []byte) map[string][]byte {
		parts := map[string][]byte{}
		for k, v := range good {
			parts[k] = v
		}
		if data == nil {
			delete(parts, path)
		} else {
			parts[path] = data
		}
		return parts
	}
	fingerprints := func(mutate func(map[string]any)) []byte {
		doc := map[string]any{"algorithms": map[string]any{"browserFP": "browser-fp-v1"}, "sessionId": sess.SID, "suite": "derive-v2"}
		mutate(doc)
		return line(t, doc)
	}
	for name, c := range map[string]struct {
		parts  map[string][]byte
		status int
	}{
		"not canonical":      {with(DerivedFingerprintsPath, []byte(`{ "sessionId": "`+sess.SID+`", "suite": "derive-v2" }`+"\n")), http.StatusUnprocessableEntity},
		"no final line feed": {with(DerivedFingerprintsPath, bytes.TrimSuffix(good[DerivedFingerprintsPath], []byte("\n"))), http.StatusUnprocessableEntity},
		"other session":      {with(DerivedFingerprintsPath, fingerprints(func(d map[string]any) { d["sessionId"] = "s_other00" })), http.StatusUnprocessableEntity},
		"two suites":         {with(DerivedFingerprintsPath, fingerprints(func(d map[string]any) { d["suite"] = "derive-v1" })), http.StatusUnprocessableEntity},
		"network conflict": {with(DerivedFingerprintsPath, fingerprints(func(d map[string]any) {
			d["algorithms"] = map[string]any{"ja4": "ja4-v2"}
		})), http.StatusUnprocessableEntity},
		"anomaly of another session": {with(IndexAnomaliesPath, []byte(strings.ReplaceAll(string(good[IndexAnomaliesPath]), sess.SID, "s_other00"))), http.StatusUnprocessableEntity},
		"bad uniqueness":             {with(IndexUniquenessPath, []byte(`[1]`)), http.StatusUnprocessableEntity},
		"unknown part":               {with("derived/network.json", []byte("{}\n")), http.StatusBadRequest},
		"no fingerprints":            {with(DerivedFingerprintsPath, nil), http.StatusBadRequest},
	} {
		if rec := put(sealed, c.parts); rec.Code != c.status {
			t.Errorf("%s: %d %s, want %d", name, rec.Code, rec.Body, c.status)
		}
	}
	if rec := put(strings.Repeat("0", 64), good); rec.Code != http.StatusConflict {
		t.Errorf("stale basedOn = %d %s", rec.Code, rec.Body)
	}

	// 4. A valid upload is sealed verbatim, with the union of the algorithms, and leaves the list.
	rec = put(sealed, good)
	if rec.Code != http.StatusOK {
		t.Fatalf("upload = %d %s", rec.Code, rec.Body)
	}
	var answer struct{ Manifest string }
	decodeBody(t, rec, &answer)
	m := h.manifest(sess.SID)
	if cur, _, _ := h.st.BundleOf(ctx, sess.SID); answer.Manifest != cur || cur == sealed {
		t.Fatalf("upload answered %s, bundle is %s (was %s)", answer.Manifest, cur, sealed)
	}
	for _, path := range []string{DerivedFingerprintsPath, DerivedAnomaliesPath} {
		f, ok := fileEntry(m, path)
		content, _ := h.st.Blobs().Get(ctx, f.SHA256)
		if !ok || f.Role != bundle.RoleDerivedCache || !bytes.Equal(content, good[path]) {
			t.Errorf("%s in the bundle = %+v (%v)", path, f, ok)
		}
	}
	if _, ok := fileEntry(m, IndexAnomaliesPath); ok {
		t.Error("an index part was sealed")
	}
	if m.Algorithms["suite"] != "derive-v2" || m.Algorithms["browserFP"] != "browser-fp-v1" || m.Algorithms["rules"] != "rules-v1" || m.Algorithms["ja4"] != "ja4-v1" {
		t.Errorf("algorithms = %v", m.Algorithms)
	}
	if after, _ := AnalysisInputs(m); after != inputs {
		t.Errorf("sealing the analysis changed the inputs digest")
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending", nil, ""), &pending)
	if len(pending.Items) != 0 {
		t.Errorf("pending after the upload = %+v", pending)
	}
	dir := t.TempDir() + "/bundle"
	if err := bundle.ExportDir(ctx, m, h.st.Blobs(), dir); err != nil {
		t.Fatal(err)
	}
	if _, err := bundle.ReadDir(dir, h.signer.Public()); err != nil {
		t.Fatalf("resealed bundle does not verify: %v", err)
	}

	// 5. The operator endpoints read the index parts: by default only of visitors who opted in.
	var page struct {
		Items []map[string]any `json:"items"`
		Next  *string          `json:"next"`
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/v1/anomalies", nil, ""), &page)
	if len(page.Items) != 0 {
		t.Fatalf("anomalies of a session without contribution = %+v", page)
	}
	retained, _ := New(Config{Origin: "lab", AnomaliesScope: AnomaliesRetained}, h.st)
	decodeBody(t, adminCall(t, retained.AdminHandler("", false), http.MethodGet, "/v1/anomalies", nil, ""), &page)
	if len(page.Items) != 3 {
		t.Errorf("anomalies in the retained scope = %+v", page)
	}
	if err := h.st.SetContribution(ctx, sess.SID, true); err != nil {
		t.Fatal(err)
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/v1/anomalies?limit=2", nil, ""), &page)
	if len(page.Items) != 2 || page.Next == nil || page.Items[0]["ruleId"] != "automation-traces" {
		t.Fatalf("first anomaly page = %+v", page)
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/v1/anomalies?limit=2&cursor="+*page.Next, nil, ""), &page)
	if len(page.Items) != 1 || page.Next != nil || page.Items[0]["ruleId"] != "render-noise" {
		t.Errorf("second anomaly page = %+v", page)
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/v1/anomalies?kind=spoofing&os=linux", nil, ""), &page)
	if len(page.Items) != 1 || page.Items[0]["severity"] != "medium" {
		t.Errorf("filtered anomalies = %+v", page)
	}
	if rec := adminCall(t, admin, http.MethodGet, "/v1/anomalies?kind=fraud", nil, ""); rec.Code != http.StatusBadRequest {
		t.Errorf("unknown kind = %d", rec.Code)
	}

	// 6. New evidence makes the analysis stale: the documents leave the bundle, the session is
	// pending again and its anomalies are gone.
	if status, _, raw := h.collect(payload(sess.SID, h.nonce(sess.SID), payloadOpts{payloadID: uuid(2), signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
		t.Fatalf("second collect = %d %s", status, raw)
	}
	m = h.manifest(sess.SID)
	if _, ok := fileEntry(m, DerivedFingerprintsPath); ok || m.Algorithms["suite"] != "" {
		t.Errorf("stale analysis kept: %v", m.Algorithms)
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending", nil, ""), &pending)
	if len(pending.Items) != 1 {
		t.Errorf("pending after new evidence = %+v", pending)
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/v1/anomalies", nil, ""), &page)
	if len(page.Items) != 0 {
		t.Errorf("stale anomalies listed: %+v", page)
	}

	// 7. The feed lists every seal once since the visitor opted in (the store's contribution was set
	// above), none before, and continues from its cursor.
	if status, _, raw := h.collect(payload(sess.SID, h.nonce(sess.SID), payloadOpts{payloadID: uuid(3), signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
		t.Fatalf("third collect = %d %s", status, raw)
	}
	var feed struct {
		Items []feedItem `json:"items"`
		Next  string     `json:"next"`
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/bundles?limit=1000", nil, ""), &feed)
	if len(feed.Items) < 2 || feed.Items[0].Type != "sealed" || feed.Items[0].SID != sess.SID || feed.Next == "" {
		t.Fatalf("feed = %+v", feed)
	}
	for i := 1; i < len(feed.Items); i++ {
		if feed.Items[i].Seq <= feed.Items[i-1].Seq || *feed.Items[i].Manifest == *feed.Items[i-1].Manifest {
			t.Errorf("feed items %d and %d: %+v %+v", i-1, i, feed.Items[i-1], feed.Items[i])
		}
	}
	for _, it := range feed.Items {
		if *it.Manifest == sealed || !it.Contributes {
			t.Errorf("a seal from before the opt-in: %+v", it)
		}
	}
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/bundles?after="+feed.Next, nil, ""), &feed)
	if len(feed.Items) != 0 {
		t.Errorf("feed after its end = %+v", feed)
	}
	if rec := adminCall(t, admin, http.MethodGet, "/admin/v1/bundles?after=20250101.1.0", nil, ""); rec.Code != http.StatusGone {
		t.Errorf("expired cursor = %d", rec.Code)
	}
}

func TestStatsEndpoints(t *testing.T) {
	h := newHarness(t, nil)
	admin := h.svc.AdminHandler("", false)
	example, err := os.ReadFile(filepath.Join(repoRoot, "schemas", "examples", "report-stats.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	doc := func(fp, from, to string, minCount int) []byte {
		var d map[string]any
		if err := json.Unmarshal(example, &d); err != nil {
			t.Fatal(err)
		}
		d["fingerprint"].(map[string]any)["id"] = fp
		d["minCount"] = minCount
		window := d["window"].(map[string]any)
		window["from"], window["to"] = from, to
		data, _ := json.Marshal(d)
		return data
	}
	if rec := adminCall(t, admin, http.MethodGet, "/v1/stats", nil, ""); rec.Code != http.StatusNotFound {
		t.Errorf("stats before any upload = %d", rec.Code)
	}
	for _, d := range [][]byte{doc("browserFP", "2026-11-01", "2026-11-30", 10), doc("browserFP", "2026-10-31", "2026-11-29", 10), doc("deviceFP", "2026-11-01", "2026-11-30", 10)} {
		if rec := adminCall(t, admin, http.MethodPut, "/admin/v1/stats", bytes.NewReader(d), "application/json"); rec.Code != http.StatusNoContent {
			t.Fatalf("PUT stats = %d %s", rec.Code, rec.Body)
		}
	}
	rec := adminCall(t, admin, http.MethodGet, "/v1/stats", nil, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"to":"2026-11-30"`) || !strings.Contains(rec.Body.String(), "browserFP") {
		t.Errorf("default stats = %d %s", rec.Code, rec.Body)
	}
	rec = adminCall(t, admin, http.MethodGet, "/v1/stats?fingerprint=browserFP&from=2026-10-31&to=2026-11-29", nil, "")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"from":"2026-10-31"`) {
		t.Errorf("stored window = %d %s", rec.Code, rec.Body)
	}
	for _, q := range []string{"from=2026-11-02&to=2026-11-30", "minCount=5", "from=2026-11-01", "fingerprint=userFP", "minCount=x"} {
		if rec := adminCall(t, admin, http.MethodGet, "/v1/stats?"+q, nil, ""); rec.Code != http.StatusBadRequest {
			t.Errorf("GET /v1/stats?%s = %d, want 400", q, rec.Code)
		}
	}
	for _, bad := range [][]byte{[]byte(`{`), doc("userFP", "2026-11-01", "2026-11-30", 10), doc("browserFP", "2026-11-30", "2026-11-01", 10), doc("browserFP", "2026-11-01", "2026-11-30", 1)} {
		if rec := adminCall(t, admin, http.MethodPut, "/admin/v1/stats", bytes.NewReader(bad), "application/json"); rec.Code != http.StatusBadRequest {
			t.Errorf("PUT %s = %d, want 400", bad, rec.Code)
		}
	}
}

func TestAdminToken(t *testing.T) {
	h := newHarness(t, nil)
	token := strings.Repeat("t", 40)
	admin := h.svc.AdminHandler(token, false)
	if rec := adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending", nil, ""); rec.Code != http.StatusUnauthorized || rec.Header().Get("WWW-Authenticate") == "" {
		t.Errorf("without a token = %d", rec.Code)
	}
	req := httptest.NewRequest(http.MethodGet, "/admin/v1/analysis/pending", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	admin.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Errorf("with the token = %d %s", rec.Code, rec.Body)
	}
	// The public routes do not include the admin ones.
	if r := h.do(http.MethodGet, "/admin/v1/analysis/pending", nil, nil); r.status == http.StatusOK {
		t.Error("the public mux serves the admin API")
	}
}

// Until there is a Service, the admin listener says so to whom it would answer, and to nobody else.
func TestAdminStarting(t *testing.T) {
	token := strings.Repeat("t", 40)
	for _, c := range []struct {
		name            string
		admin           http.Handler
		host, bearer    string
		status          int
		code, comeAgain string
	}{
		{"on a loopback listener", AdminStarting("", "", true, nil), "127.0.0.1:9443", "", http.StatusServiceUnavailable, "starting", "1"},
		{"for another host", AdminStarting("", "", true, nil), "page.example", "", http.StatusMisdirectedRequest, "not-loopback", ""},
		{"with the token", AdminStarting(token, "", false, nil), "admin.example", token, http.StatusServiceUnavailable, "starting", "1"},
		{"without the token", AdminStarting(token, "", false, nil), "admin.example", "", http.StatusUnauthorized, "unauthorized", ""},
	} {
		for _, path := range []string{"/admin/v1/analysis/pending", "/admin/v1/stats", "/nothing"} {
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.Host = c.host
			if c.bearer != "" {
				req.Header.Set("Authorization", "Bearer "+c.bearer)
			}
			rec := httptest.NewRecorder()
			c.admin.ServeHTTP(rec, req)
			var problem struct{ Code string }
			_ = json.Unmarshal(rec.Body.Bytes(), &problem)
			if rec.Code != c.status || problem.Code != c.code || rec.Header().Get("Retry-After") != c.comeAgain {
				t.Errorf("%s, GET %s = %d %q, Retry-After %q, want %d %q, %q", c.name, path,
					rec.Code, problem.Code, rec.Header().Get("Retry-After"), c.status, c.code, c.comeAgain)
			}
		}
	}
}

func TestPendingLongPoll(t *testing.T) {
	h := newHarness(t, nil)
	admin := h.svc.AdminHandler("", false)
	start := time.Now()
	var pending pendingList
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending?wait=1", nil, ""), &pending)
	if len(pending.Items) != 0 || time.Since(start) < 900*time.Millisecond {
		t.Errorf("empty long poll = %+v after %v", pending, time.Since(start))
	}
	id := h.openConn(0x0a0a)
	sess := h.session()
	go func() {
		time.Sleep(100 * time.Millisecond)
		_ = h.st.BindConn(context.Background(), id, sess.SID)
		_, _ = h.svc.RebuildBundle(context.Background(), sess.SID)
	}()
	start = time.Now()
	decodeBody(t, adminCall(t, admin, http.MethodGet, "/admin/v1/analysis/pending?wait=10", nil, ""), &pending)
	if len(pending.Items) != 1 || time.Since(start) > 5*time.Second {
		t.Errorf("long poll woke with %+v after %v", pending, time.Since(start))
	}
}

// A loopback admin listener answers only requests for a loopback host from no web page of
// another origin: a page that rebinds its own name to 127.0.0.1 is refused (review finding
// contracts-api-4).
func TestLoopbackAdminRefusesRebinding(t *testing.T) {
	h := newHarness(t, nil)
	admin := h.svc.AdminHandler("", true)
	call := func(method, path, host, origin string) int {
		req := httptest.NewRequest(method, path, strings.NewReader("{}"))
		req.Host = host
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		admin.ServeHTTP(rec, req)
		return rec.Code
	}
	for _, host := range []string{"127.0.0.1:9090", "localhost:9090", "LOCALHOST", "[::1]:9090", "127.0.0.2"} {
		if code := call(http.MethodGet, "/admin/v1/bundles?after=", host, ""); code != http.StatusOK {
			t.Errorf("Host %s = %d", host, code)
		}
	}
	for _, c := range []struct{ method, path, host, origin string }{
		{http.MethodGet, "/admin/v1/bundles?after=", "rebind.attacker.example:9090", "http://rebind.attacker.example:9090"},
		{http.MethodGet, "/admin/v1/analysis/pending", "rebind.attacker.example:9090", ""},
		{http.MethodPut, "/admin/v1/stats", "rebind.attacker.example", ""},
		{http.MethodGet, "/v1/anomalies", "", ""},
		{http.MethodGet, "/v1/anomalies", "127.0.0.1.attacker.example", ""},
	} {
		if code := call(c.method, c.path, c.host, c.origin); code != http.StatusMisdirectedRequest {
			t.Errorf("%s %s with Host %q = %d", c.method, c.path, c.host, code)
		}
	}
	if code := call(http.MethodGet, "/admin/v1/analysis/pending", "127.0.0.1:9090", "https://attacker.example"); code != http.StatusForbidden {
		t.Errorf("a cross-origin page = %d", code)
	}
	if code := call(http.MethodGet, "/admin/v1/analysis/pending", "127.0.0.1:9090", "http://localhost:3000"); code != http.StatusOK {
		t.Errorf("a loopback page = %d", code)
	}
}

// The derived upload takes any analysis within 32 MiB: the limit counts the parts' content, and
// the multipart framing around them comes on top (docs/specs/evidence-bundle.md, "One analysis").
func TestDerivedUploadCountsTheAnalysis(t *testing.T) {
	upload := func(index int) (map[string][]byte, error) {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		const idx = 1 << 20
		for _, part := range []struct {
			name string
			n    int
		}{{DerivedFingerprintsPath, maxAnalysisUpload - idx}, {IndexUniquenessPath, index}} {
			w, err := mw.CreateFormFile(part.name, part.name)
			if err != nil {
				t.Fatal(err)
			}
			w.Write(bytes.Repeat([]byte{'x'}, part.n))
		}
		mw.Close()
		if body.Len() <= maxAnalysisUpload {
			t.Fatalf("the body has %d bytes", body.Len())
		}
		r := httptest.NewRequest(http.MethodPost, "/admin/analysis", &body)
		r.Header.Set("Content-Type", mw.FormDataContentType())
		return readParts(httptest.NewRecorder(), r)
	}
	parts, err := upload(1 << 20) // exactly 32 MiB of content
	if err != nil || len(parts[DerivedFingerprintsPath])+len(parts[IndexUniquenessPath]) != maxAnalysisUpload {
		t.Errorf("an analysis of 32 MiB: %v", err)
	}
	if _, err := upload(1<<20 + 1); err == nil || !strings.Contains(err.Error(), "too-large") {
		t.Errorf("an analysis one byte over 32 MiB: %v", err)
	}
}

// Pages of the stats origins may read GET /v1/stats, and nothing else of the admin listener: the
// anomaly list names sessions, and the other routes hold bundles. An origin that is not listed,
// or no list at all, keeps the listener as closed as before.
func TestStatsOrigins(t *testing.T) {
	const dash, other = "https://dash.example", "https://attacker.example"
	token := strings.Repeat("t", 40)
	h := newHarness(t, func(c *Config) { c.StatsOrigins = []string{dash} })
	example, err := os.ReadFile(filepath.Join(repoRoot, "schemas", "examples", "report-stats.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, loopback := range []bool{true, false} {
		admin := h.svc.AdminHandler(token, loopback)
		call := func(method, path, origin string, hdr map[string]string) *httptest.ResponseRecorder {
			var body io.Reader
			if method == http.MethodPut {
				body = bytes.NewReader(example)
			}
			req := httptest.NewRequest(method, path, body)
			req.Host = "127.0.0.1:9090"
			if origin != "" {
				req.Header.Set("Origin", origin)
			}
			for k, v := range hdr {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			admin.ServeHTTP(rec, req)
			return rec
		}
		bearer := map[string]string{"Authorization": "Bearer " + token}
		if rec := call(http.MethodPut, "/admin/v1/stats", "", map[string]string{"Authorization": "Bearer " + token, "Content-Type": "application/json"}); rec.Code != http.StatusNoContent {
			t.Fatalf("PUT stats = %d %s", rec.Code, rec.Body)
		}

		// The preflight carries no token, and gets the CORS headers alone.
		pre := call(http.MethodOptions, "/v1/stats", dash, map[string]string{
			"Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization",
			"Access-Control-Request-Private-Network": "true",
		})
		if pre.Code != http.StatusNoContent || pre.Header().Get("Access-Control-Allow-Origin") != dash ||
			pre.Header().Get("Access-Control-Allow-Methods") != "GET, HEAD" || pre.Header().Get("Access-Control-Allow-Headers") != "Authorization" ||
			pre.Header().Get("Access-Control-Allow-Private-Network") != "true" || pre.Header().Get("Access-Control-Allow-Credentials") != "" || pre.Body.Len() != 0 {
			t.Errorf("loopback %v: preflight = %d %v", loopback, pre.Code, pre.Header())
		}
		get := call(http.MethodGet, "/v1/stats", dash, bearer)
		if get.Code != http.StatusOK || get.Header().Get("Access-Control-Allow-Origin") != dash ||
			get.Header().Get("Access-Control-Allow-Credentials") != "" || !slices.Contains(get.Header().Values("Vary"), "Origin") {
			t.Errorf("loopback %v: GET from the dashboard = %d %v", loopback, get.Code, get.Header())
		}
		// A listed origin does not stand in for the token.
		if rec := call(http.MethodGet, "/v1/stats", dash, nil); rec.Code != http.StatusUnauthorized || rec.Header().Get("Access-Control-Allow-Origin") != dash {
			t.Errorf("loopback %v: GET without the token = %d %v", loopback, rec.Code, rec.Header())
		}

		// Nothing else opens to the dashboard.
		for _, c := range []struct {
			method, path string
			hdr          map[string]string
		}{
			{http.MethodGet, "/v1/anomalies", bearer},
			{http.MethodOptions, "/v1/anomalies", map[string]string{"Access-Control-Request-Method": "GET"}},
			{http.MethodGet, "/admin/v1/bundles?after=", bearer},
			{http.MethodPut, "/admin/v1/stats", bearer},
			{http.MethodOptions, "/v1/stats", map[string]string{"Access-Control-Request-Method": "PUT"}},
		} {
			rec := call(c.method, c.path, dash, c.hdr)
			if rec.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Errorf("loopback %v: %s %s from the dashboard has CORS headers %v", loopback, c.method, c.path, rec.Header())
			}
			if loopback && rec.Code != http.StatusForbidden {
				t.Errorf("loopback %v: %s %s from the dashboard = %d", loopback, c.method, c.path, rec.Code)
			}
		}
		// Another origin reads nothing.
		for _, m := range []string{http.MethodGet, http.MethodOptions} {
			rec := call(m, "/v1/stats", other, map[string]string{"Authorization": "Bearer " + token, "Access-Control-Request-Method": "GET"})
			if rec.Header().Get("Access-Control-Allow-Origin") != "" || loopback && rec.Code != http.StatusForbidden {
				t.Errorf("loopback %v: %s /v1/stats from another origin = %d %v", loopback, m, rec.Code, rec.Header())
			}
		}
	}

	// Without a list, the dashboard is another origin like any.
	closed := newHarness(t, nil).svc.AdminHandler("", true)
	req := httptest.NewRequest(http.MethodOptions, "/v1/stats", nil)
	req.Host = "127.0.0.1:9090"
	req.Header.Set("Origin", dash)
	req.Header.Set("Access-Control-Request-Method", "GET")
	rec := httptest.NewRecorder()
	closed.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden || rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Errorf("no list: preflight = %d %v", rec.Code, rec.Header())
	}
	// While the server starts, the dashboard learns to come again.
	statsToken := strings.Repeat("s", 40)
	starting := AdminStarting("", statsToken, true, []string{dash})
	req = httptest.NewRequest(http.MethodGet, "/v1/stats", nil)
	req.Host = "127.0.0.1:9090"
	req.Header.Set("Origin", dash)
	req.Header.Set("Authorization", "Bearer "+statsToken)
	rec = httptest.NewRecorder()
	starting.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Access-Control-Allow-Origin") != dash || rec.Header().Get("Access-Control-Expose-Headers") != "Retry-After" {
		t.Errorf("starting = %d %v", rec.Code, rec.Header())
	}
}

// The stats token reads GET /v1/stats and nothing else, whatever the listener: a dashboard's page
// that holds it, and loses it, exports no bundle and writes nothing. On a loopback listener without
// an admin token, a page of a stats origin still needs it.
func TestStatsToken(t *testing.T) {
	const dash = "https://dash.example"
	token, statsToken := strings.Repeat("t", 40), strings.Repeat("s", 40)
	h := newHarness(t, func(c *Config) { c.StatsOrigins, c.StatsToken = []string{dash}, statsToken })
	example, err := os.ReadFile(filepath.Join(repoRoot, "schemas", "examples", "report-stats.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	call := func(admin http.Handler, method, path, origin, bearer string) *httptest.ResponseRecorder {
		var body io.Reader
		if method == http.MethodPut {
			body = bytes.NewReader(example)
		}
		req := httptest.NewRequest(method, path, body)
		req.Host = "127.0.0.1:9090"
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if method == http.MethodPut {
			req.Header.Set("Content-Type", "application/json")
		}
		rec := httptest.NewRecorder()
		admin.ServeHTTP(rec, req)
		return rec
	}
	withToken := h.svc.AdminHandler(token, false)
	if rec := call(withToken, http.MethodPut, "/admin/v1/stats", "", token); rec.Code != http.StatusNoContent {
		t.Fatalf("PUT stats with the admin token = %d %s", rec.Code, rec.Body)
	}
	for _, admin := range []struct {
		name    string
		handler http.Handler
	}{
		{"admin token, not loopback", withToken},
		{"admin token, loopback", h.svc.AdminHandler(token, true)},
		{"no admin token, loopback", h.svc.AdminHandler("", true)},
	} {
		for _, m := range []string{http.MethodGet, http.MethodHead} {
			if rec := call(admin.handler, m, "/v1/stats", dash, statsToken); rec.Code != http.StatusOK || rec.Header().Get("Access-Control-Allow-Origin") != dash {
				t.Errorf("%s: %s /v1/stats with the stats token = %d %v", admin.name, m, rec.Code, rec.Header())
			}
			if rec := call(admin.handler, m, "/v1/stats", "", statsToken); rec.Code != http.StatusOK {
				t.Errorf("%s: %s /v1/stats with the stats token, no page = %d", admin.name, m, rec.Code)
			}
		}
		// Every other route refuses the stats token, a page's request or not.
		for _, c := range []struct{ method, path string }{
			{http.MethodGet, "/v1/anomalies"},
			{http.MethodGet, "/admin/v1/bundles?after="},
			{http.MethodGet, "/admin/v1/analysis/pending"},
			{http.MethodPut, "/admin/v1/stats"},
		} {
			rec := call(admin.handler, c.method, c.path, "", statsToken)
			if admin.name == "no admin token, loopback" {
				continue // that listener takes requests without a token: a page cannot send them
			}
			if rec.Code != http.StatusUnauthorized {
				t.Errorf("%s: %s %s with the stats token = %d", admin.name, c.method, c.path, rec.Code)
			}
		}
		// A page of the stats origin with no token, or with another, reads nothing; the 401 is
		// readable, with Vary.
		for _, bearer := range []string{"", strings.Repeat("x", 40)} {
			rec := call(admin.handler, http.MethodGet, "/v1/stats", dash, bearer)
			if rec.Code != http.StatusUnauthorized || rec.Header().Get("Access-Control-Allow-Origin") != dash ||
				!slices.Contains(rec.Header().Values("Vary"), "Origin") || strings.Contains(rec.Body.String(), "\"generatedAt\"") {
				t.Errorf("%s: GET /v1/stats from the page with token %q = %d %v", admin.name, bearer, rec.Code, rec.Header())
			}
		}
	}

	// Origins near the listed one are other origins.
	loop := h.svc.AdminHandler(token, true)
	for _, near := range []string{
		"https://dash.example.attacker.example", "https://evil-dash.example", "https://dash.example:443",
		"http://dash.example", "HTTPS://DASH.EXAMPLE", "https://dash.example/", "null", "https://dash.exampl",
	} {
		rec := call(loop, http.MethodGet, "/v1/stats", near, statsToken)
		if rec.Code != http.StatusForbidden || rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("GET /v1/stats from %q = %d %v", near, rec.Code, rec.Header())
		}
	}
	// Firefox asks again before a HEAD.
	pre := httptest.NewRequest(http.MethodOptions, "/v1/stats", nil)
	pre.Host = "127.0.0.1:9090"
	pre.Header.Set("Origin", dash)
	pre.Header.Set("Access-Control-Request-Method", http.MethodHead)
	rec := httptest.NewRecorder()
	loop.ServeHTTP(rec, pre)
	if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Origin") != dash {
		t.Errorf("HEAD preflight = %d %v", rec.Code, rec.Header())
	}
	// With stats origins and neither token, a page of one reads nothing (nunchi-server does not
	// start so); a request without Origin is answered as on any listener without a token.
	open := adminGuard(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }), "", "", true, []string{dash})
	if rec := call(open, http.MethodGet, "/v1/stats", dash, ""); rec.Code != http.StatusUnauthorized {
		t.Errorf("no token at all: a page reads %d", rec.Code)
	}
	if rec := call(open, http.MethodGet, "/v1/stats", "", ""); rec.Code != http.StatusOK {
		t.Errorf("no token at all: a request without Origin = %d", rec.Code)
	}
	// A 503 while starting carries Vary too.
	starting := AdminStarting(token, statsToken, false, []string{dash})
	if rec := call(starting, http.MethodGet, "/v1/stats", dash, statsToken); rec.Code != http.StatusServiceUnavailable ||
		!slices.Contains(rec.Header().Values("Vary"), "Origin") || rec.Header().Get("Access-Control-Allow-Origin") != dash {
		t.Errorf("starting with the stats token = %d %v", rec.Code, rec.Header())
	}
	if rec := call(starting, http.MethodGet, "/admin/v1/bundles", "", statsToken); rec.Code != http.StatusUnauthorized {
		t.Errorf("starting: bundles with the stats token = %d", rec.Code)
	}
}
