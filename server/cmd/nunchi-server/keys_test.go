package main

import (
	"bytes"
	"context"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// keyKind is a line of the table of keys in internal/store/doc.go.
type keyKind struct {
	name  string
	key   *regexp.Regexp
	stays bool // after the deletion of the visit that it is of
}

func keyKinds(t *testing.T) (kinds []keyKind) {
	t.Helper()
	doc, err := os.ReadFile("../../internal/store/doc.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range regexp.MustCompile(`(?m)^//\t(\S+:\S+) .* (goes|stays)$`).FindAllStringSubmatch(string(doc), -1) {
		var key strings.Builder
		for i, part := range regexp.MustCompile(`<[^>]+>`).Split(m[1], -1) {
			if i > 0 {
				key.WriteString(`[^:{}]+`)
			}
			key.WriteString(regexp.QuoteMeta(part))
		}
		kinds = append(kinds, keyKind{m[1], regexp.MustCompile("^nunchi:" + key.String() + "$"), m[2] == "stays"})
	}
	if len(kinds) < 60 {
		t.Fatalf("the table has %d kinds of keys", len(kinds))
	}
	return kinds
}

// analyse uploads an analysis of a session's bundle, as the worker does.
func (s *testServer) analyse(sid string) {
	s.t.Helper()
	report := map[string]any{}
	if err := json.Unmarshal(example(s.t, "visitor-report.example.json", nil), &report); err != nil {
		s.t.Fatal(err)
	}
	layers := map[string]any{}
	for name, algo := range map[string]string{"browserFP": "browser-fp-v1", "deviceFP": "device-fp-v1", "networkFP": "network-fp-v1"} {
		layers[name] = map[string]any{"algo": algo, "complete": true, "components": map[string]any{}, "missing": []any{}, "value": "x"}
	}
	adapters := slices.DeleteFunc(report["adapters"].([]any), func(a any) bool { return a.(map[string]any)["layer"] == "network" })
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for path, doc := range map[string]any{
		ingest.DerivedFingerprintsPath: map[string]any{
			"algorithms": map[string]any{"browserFP": "browser-fp-v1"}, "derivedVersion": 1, "layers": layers, "sessionId": sid, "suite": "derive-v2", "derived": map[string]any{},
			"signals": map[string]any{"env.navigator": map[string]any{"window": map[string]any{"hash": "x", "norm": "norm-generic-v1", "ok": true, "v": 1}}},
		},
		ingest.DerivedAnomaliesPath: map[string]any{
			"algorithms": map[string]any{"verdicts": "verdicts-v1"}, "derivedVersion": 1, "results": []any{}, "sessionId": sid, "suite": "derive-v2",
			"summary": map[string]any{}, "verdicts": report["verdicts"],
		},
		ingest.DerivedAdaptersPath: map[string]any{"adapters": adapters, "algorithms": map[string]any{}, "derivedVersion": 1, "sessionId": sid, "suite": "derive-v2"},
		ingest.IndexUniquenessPath: report["uniqueness"],
		ingest.IndexAnomaliesPath: []any{map[string]any{
			"sessionId": sid, "observedAt": "2026-12-02T09:00:00.000Z", "os": "linux", "browser": "Chrome 143", "kind": "bot", "ruleId": "automation-traces",
			"finding": "hit", "severity": "high", "signals": []any{"env.navigator"}, "params": map[string]any{}, "summary": "example",
		}},
	} {
		line, err := canonjson.Line(doc)
		if err != nil {
			s.t.Fatal(err)
		}
		part, err := mw.CreateFormField(path)
		if err != nil {
			s.t.Fatal(err)
		}
		_, _ = part.Write(line)
	}
	_ = mw.Close()
	digest, _, err := s.store.BundleOf(context.Background(), sid)
	if err != nil {
		s.t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPut, "http://127.0.0.1/admin/v1/bundles/"+sid+"/derived?basedOn="+digest, &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	rec := httptest.NewRecorder()
	s.svc.AdminHandler("", false).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		s.t.Fatalf("the analysis = %d %s", rec.Code, rec.Body)
	}
}

// A visit that uses every feature makes only keys that the table in internal/store/doc.go has, and
// its deletion leaves only those that the table says stay.
func TestWhatAVisitLeaves(t *testing.T) {
	ctx := context.Background()
	kinds := keyKinds(t)
	mr := miniredis.RunT(t)
	s := startServer(t, nil, append(allProbes(), "-redis", "redis://"+mr.Addr()+"/0")...)
	b := s.browser()
	seen := map[string]bool{}
	kindOf := func(key string) *keyKind {
		for i := range kinds {
			if kinds[i].key.MatchString(key) {
				return &kinds[i]
			}
		}
		t.Errorf("the table has no key like %s", key)
		return &keyKind{}
	}
	look := func() {
		t.Helper()
		for _, key := range mr.Keys() {
			seen[kindOf(key).name] = true
		}
	}
	must := func(status int, a answer) {
		t.Helper()
		if a.status != status {
			t.Fatalf("status %d, want %d: %s", a.status, status, a.body)
		}
		look()
	}
	choose := func(contribute string) {
		t.Helper()
		must(http.StatusOK, b.call(b.tcp, http.MethodPut, "/v1/report/contribution", []byte(`{"contribute":`+contribute+`}`)))
	}

	sess := b.session(b.tcp)
	look()
	b.probeVisit(sess)
	look()
	upload, refused := []byte("an upload of the visit"), []byte("that is none, and as l")
	blob := func(data []byte) map[string]any {
		return map[string]any{"ref": store.Digest(data), "sha256": store.Digest(data), "mediaType": "application/octet-stream", "bytes": len(data), "encoding": "upload"}
	}
	must(http.StatusOK, b.call(b.udp, http.MethodPost, "/collect", example(t, "collect-payload.example.json", map[string]any{
		"sid": sess.SID, "nonce": sess.Nonce, "mode": "full", "planId": nil, "blobs": []any{blob(upload), blob(refused)},
		"signals": []map[string]any{{"id": "env.navigator", "v": 1, "ctx": "window", "ok": true, "err": nil, "ms": 1, "raw": map[string]any{"userAgent": "x"}}},
	})))
	must(http.StatusCreated, b.call(b.tcp, http.MethodPut, "/blobs/"+store.Digest(upload), upload))
	must(http.StatusBadRequest, b.call(b.tcp, http.MethodPut, "/blobs/"+store.Digest(refused), upload[:len(refused)]))
	must(http.StatusOK, b.call(b.tcp, http.MethodPost, "/session", nil))

	choose("true")
	s.analyse(sess.SID)
	must(http.StatusCreated, b.call(b.tcp, http.MethodPost, "/v1/revisit-tests", []byte("{}")))
	must(http.StatusCreated, b.call(b.tcp, http.MethodPost, "/v1/revisit-tests", []byte("{}")))
	choose("false")
	s.analyse(sess.SID)
	choose("true")
	choose("false")
	choose("true")
	// Once more without the visitor cookie, so that no cookie leads to what the last one did.
	var cookie string
	at, err := url.Parse(b.url(b.tcp, "/"))
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range b.tcp.Jar.Cookies(at) {
		if c.Name == "nunchi_sid" {
			cookie = c.Name + "=" + c.Value
		}
	}
	bare := &http.Client{Transport: b.tcp.Transport}
	must(http.StatusOK, b.call(bare, http.MethodPut, "/v1/report/contribution", []byte(`{"contribute":true}`), "Cookie", cookie))
	must(http.StatusOK, b.call(b.udp, http.MethodGet, "/v1/report", nil))
	// What no module of the server does now: an observation of the session itself, and one too large.
	for size, stored := range map[int]bool{1: true, store.MaxObservationBytes: false} {
		err := s.store.ObserveSession(ctx, sess.SID, store.Observation{Kind: "stun", Data: json.RawMessage(`{"x":"` + strings.Repeat("x", size) + `"}`)})
		if (err == nil) != stored {
			t.Errorf("an observation of %d bytes: %v", size, err)
		}
	}
	look()

	if a := b.call(b.tcp, http.MethodDelete, "/v1/report", nil); a.status != http.StatusOK {
		t.Fatalf("the deletion = %d %s", a.status, a.body)
	}
	var left []string
	defer func() {
		for _, k := range left {
			t.Errorf("the deletion leaves %s", k)
		}
	}()
	eventually(t, "what goes is gone", func() bool {
		left = slices.DeleteFunc(mr.Keys(), func(k string) bool { return kindOf(k).stays })
		return len(left) == 0
	})
	// What stays has no more of the visit than its id.
	for _, key := range holding(mr, sess.Nonce, strings.ReplaceAll(sess.Nonce, "_", "-")) {
		t.Errorf("%s has the visit's nonce", key)
	}
	for _, key := range holding(mr, sess.SID) {
		if !strings.HasPrefix(key, "nunchi:feed:") && !strings.HasPrefix(key, "nunchi:reseal:2") {
			t.Errorf("%s has the visit's id", key)
		}
	}
	// The kinds that a visit makes have to be there, or the visit does not use every feature.
	for _, k := range kinds {
		if seen[k.name] {
			continue
		}
		switch k.name {
		case "sess:{<sid>}:deleting", "sess:{<sid>}:replaced-by", "nonce:{<nonce>}:late", "conn:{<conn>}:dropped", "conn:{<conn>}:dropped-kinds", "conn:{<conn>}:dropped:<kind>",
			"conn:{<conn>}:sids-full", "stats:doc:<f>:<n>:<from>:<to>", "stats:latest:<f>:<n>", "retain:swept", "reseal:swept", "aof:rewrite":
			// A deletion under way, a full session, a late payload, connections past their bounds, the
			// worker's statistics, and what hours or a real Redis bring.
		default:
			t.Errorf("the visit makes no key like %s", k.name)
		}
	}
}
