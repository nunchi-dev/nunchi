package cssprobe

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

var keyring, _ = probe.NewKeyring(bytes.Repeat([]byte{9}, 32))

func loadCatalog(t *testing.T) *Catalog {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "catalog.json"))
	if err != nil {
		t.Fatal(err)
	}
	c, err := ParseCatalog(b)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestParseCatalogRejectsBrokenCatalogs(t *testing.T) {
	good, err := os.ReadFile(filepath.Join("testdata", "catalog.json"))
	if err != nil {
		t.Fatal(err)
	}
	mutate := func(f func(map[string]any)) []byte {
		var m map[string]any
		if err := json.Unmarshal(good, &m); err != nil {
			t.Fatal(err)
		}
		f(m)
		b, _ := json.Marshal(m)
		return b
	}
	bits := func(m map[string]any) []any { return m["bits"].([]any) }
	cases := map[string][]byte{
		"format":  mutate(func(m map[string]any) { m["format"] = 2 }),
		"version": mutate(func(m map[string]any) { m["version"] = 0 }),
		"order":   mutate(func(m map[string]any) { bits(m)[2].(map[string]any)["bit"] = 7 }),
		"duplicate id": mutate(func(m map[string]any) {
			bits(m)[3].(map[string]any)["id"] = "supports.has"
			bits(m)[2].(map[string]any)["id"] = "supports.has"
		}),
		"role": mutate(func(m map[string]any) { bits(m)[2].(map[string]any)["role"] = "other" }),
		"unused bit": mutate(func(m map[string]any) {
			m["stylesheet"] = strings.ReplaceAll(m["stylesheet"].(string), "url(h/3)", "none")
		}),
		"no canary": mutate(func(m map[string]any) { bits(m)[1].(map[string]any)["role"] = "probe" }),
		"not json":  []byte("{"),
	}
	for name, b := range cases {
		if _, err := ParseCatalog(b); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

type fixture struct {
	h     *Handler
	sink  *probe.MemorySink
	token string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	sink := probe.NewMemorySink()
	h, err := NewHandler(Config{Instance: "web", Catalogs: []*Catalog{loadCatalog(t)}, Keyring: keyring, Sink: sink})
	if err != nil {
		t.Fatal(err)
	}
	return &fixture{h: h, sink: sink, token: keyring.Token("sid-css")}
}

func (f *fixture) get(t *testing.T, path string, header map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.RemoteAddr = "203.0.113.4:40404"
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, req)
	return rec
}

func TestHandlerServesStylesheetAndRecordsHits(t *testing.T) {
	f := newFixture(t)
	css := f.get(t, f.h.StylesheetURL(f.token, 3), nil)
	if css.Code != http.StatusOK || !strings.HasPrefix(css.Header().Get("Content-Type"), "text/css") ||
		css.Header().Get("Cache-Control") != "no-store" || !strings.Contains(css.Body.String(), "url(h/2)") {
		t.Fatalf("stylesheet: %d %v", css.Code, css.Header())
	}
	for _, bit := range []string{"0", "2", "4", "2"} {
		rec := f.get(t, "/cp/"+strings.ToUpper(f.token)+"/3/h/"+bit, map[string]string{
			"Accept": "image/avif,image/webp,*/*", "Sec-Fetch-Dest": "image", "Cookie": "sid=secret",
		})
		if rec.Code != http.StatusNoContent {
			t.Fatalf("hit %s: %d", bit, rec.Code)
		}
	}
	obs := f.sink.ByToken(f.token)
	if len(obs) != 5 {
		t.Fatalf("%d records: %+v", len(obs), f.sink.All())
	}
	var first, hit Record
	_ = json.Unmarshal(obs[0].Record, &first)
	_ = json.Unmarshal(obs[1].Record, &hit)
	if first.Kind != KindStylesheet || first.Catalog != "test-css" || first.Version != 3 || first.Bit != nil {
		t.Fatalf("stylesheet record: %+v", first)
	}
	if hit.Kind != KindHit || hit.Bit == nil || *hit.Bit != 0 || hit.Client != "203.0.113.4:40404" ||
		hit.Headers["sec-fetch-dest"] != "image" || hit.Headers["cookie"] != "" {
		t.Fatalf("hit record: %+v", hit)
	}

	var jsonl bytes.Buffer
	for _, o := range obs {
		jsonl.Write(o.Record)
		jsonl.WriteByte('\n')
	}
	r := Decode(loadCatalog(t), HitsFromRecords(jsonl.Bytes(), "test-css", 3))
	if r.Bits != "10101" || !r.ControlsLoaded || r.Preload || r.AllBits {
		t.Fatalf("decode: %+v", r)
	}
	want := map[string]bool{"media.prefers-color-scheme.dark": true, "supports.has": false, "font.local.calibri": false}
	for id, v := range want {
		if got, ok := r.Values[id]; !ok || got != v {
			t.Errorf("value %s = %v (present %v), want %v", id, got, ok, v)
		}
	}
}

func TestHandlerRejectsForeignRequests(t *testing.T) {
	f := newFixture(t)
	other, _ := probe.NewKeyring(bytes.Repeat([]byte{8}, 32))
	for _, path := range []string{
		"/cp/" + other.Token("sid") + "/3/s.css", // token from another key
		"/cp/" + f.token + "/9/s.css",            // unknown version
		"/cp/" + f.token + "/3/h/5",              // bit outside the catalog
		"/cp/" + f.token + "/3/h/-1",
		"/cp/" + f.token + "/3/h/02",
		"/cp/" + f.token + "/3/x",
		"/cp/" + f.token,
		"/other/" + f.token + "/3/s.css",
	} {
		if rec := f.get(t, path, nil); rec.Code != http.StatusNotFound {
			t.Errorf("%s: %d", path, rec.Code)
		}
	}
	if got := f.sink.All(); len(got) != 0 {
		t.Fatalf("rejected requests recorded: %+v", got)
	}
}

func TestDecodeDetectsPreloadingAndMissingControls(t *testing.T) {
	c := loadCatalog(t)
	all := Decode(c, []int{0, 1, 2, 3, 4})
	if !all.AllBits || !all.Preload || len(all.CanaryHits) != 1 || all.Values != nil {
		t.Fatalf("all bits: %+v", all)
	}
	none := Decode(c, nil)
	if none.ControlsLoaded || none.Values != nil || none.Bits != "00000" {
		t.Fatalf("nothing loaded: %+v", none)
	}
	odd := Decode(c, []int{0, 42, 2, 2})
	if odd.Loaded != 2 || len(odd.UnknownBits) != 1 || odd.UnknownBits[0] != 42 {
		t.Fatalf("unknown bits: %+v", odd)
	}
}

func TestSnippet(t *testing.T) {
	f := newFixture(t)
	s, err := f.h.Snippet(f.token, 3)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(s, `<link rel="stylesheet" href="/cp/`+f.token+`/3/s.css">`) || !strings.Contains(s, `id="ncp4"`) {
		t.Fatalf("snippet: %s", s)
	}
	if _, err := f.h.Snippet(f.token, 1); err == nil {
		t.Fatal("snippet for an unknown version")
	}
}

func TestNewHandlerValidation(t *testing.T) {
	c := loadCatalog(t)
	sink := probe.NewMemorySink()
	for name, cfg := range map[string]Config{
		"no sink":     {Catalogs: []*Catalog{c}},
		"no catalogs": {Sink: sink},
		"bad prefix":  {Sink: sink, Catalogs: []*Catalog{c}, Prefix: "cp"},
		"duplicate":   {Sink: sink, Catalogs: []*Catalog{c, c}},
	} {
		if _, err := NewHandler(cfg); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
