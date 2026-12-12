package cssprobe

import (
	"bytes"
	"encoding/json"
	"html"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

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

// testKey signs the channel tags in tests.
var testKey = probe.ChannelKey([]byte("lab-turn-secret-0123456789abcdef"))

type fixture struct {
	h     *Handler
	mux   *http.ServeMux
	rec   *probe.MemoryRecorder
	nonce string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	rec := probe.NewMemoryRecorder()
	nonce := store.NewID("n")
	rec.AddNonce(nonce, "sid-css")
	h, err := New(Config{Instance: "web", Catalogs: []*Catalog{loadCatalog(t)}, Key: testKey}, rec)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	h.RegisterRoutes(mux)
	return &fixture{h: h, mux: mux, rec: rec, nonce: nonce}
}

func (f *fixture) get(t *testing.T, path string, header map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req.RemoteAddr = "203.0.113.4:40404"
	req = req.WithContext(store.WithConnID(req.Context(), "c_7"))
	for k, v := range header {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	f.mux.ServeHTTP(rec, req)
	return rec
}

func record(t *testing.T, obs store.Observation) Record {
	t.Helper()
	if obs.Kind != probe.KindCSSProbes || obs.Signal != probe.SignalCSSProbe || obs.ConnID != "c_7" || obs.At.IsZero() {
		t.Fatalf("observation %+v", obs)
	}
	var r Record
	if err := json.Unmarshal(obs.Data, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestHandlerServesStylesheetAndRecordsHits(t *testing.T) {
	f := newFixture(t)
	if f.h.Name() != "cssprobe" {
		t.Fatal(f.h.Name())
	}
	css := f.get(t, f.h.StylesheetURL(f.nonce, 3), nil)
	if css.Code != http.StatusOK || !strings.HasPrefix(css.Header().Get("Content-Type"), "text/css") ||
		css.Header().Get("Cache-Control") != "no-store" || css.Header().Get("Access-Control-Allow-Origin") != "*" ||
		css.Header().Get("Access-Control-Allow-Credentials") != "" || !strings.Contains(css.Body.String(), "url(h/2)") {
		t.Fatalf("stylesheet: %d %v", css.Code, css.Header())
	}
	for _, bit := range []string{"0", "2", "4", "2"} {
		rec := f.get(t, "/cp/"+f.h.token(f.nonce)+"/3/h/"+bit, map[string]string{
			"Accept": "image/avif,image/webp,*/*", "Sec-Fetch-Dest": "image", "Cookie": "sid=secret",
		})
		if rec.Code != http.StatusNoContent || rec.Header().Get("Access-Control-Allow-Origin") != "*" {
			t.Fatalf("hit %s: %d %v", bit, rec.Code, rec.Header())
		}
	}
	obs := f.rec.ByNonce(f.nonce)
	if len(obs) != 5 {
		t.Fatalf("%d records", len(obs))
	}
	first, hit := record(t, obs[0]), record(t, obs[1])
	if first.Type != TypeStylesheet || first.Catalog != "test-css" || first.Version != 3 || first.Bit != nil {
		t.Fatalf("stylesheet record: %+v", first)
	}
	if hit.Type != TypeHit || hit.Bit == nil || *hit.Bit != 0 || hit.Client != "203.0.113.4:40404" ||
		hit.Headers["sec-fetch-dest"] != "image" || hit.Headers["cookie"] != "" {
		t.Fatalf("hit record: %+v", hit)
	}

	// Decode from bundle lines (whole observations), as the bundle writer stores them.
	var jsonl bytes.Buffer
	for _, o := range obs {
		line, _ := json.Marshal(o)
		jsonl.Write(line)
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

// Issue #83: a page that cut the loads off loads the version's cut-off URL, and the decoder then reads
// only the bits that loaded.
func TestHandlerRecordsACutOffAndDecodeLeavesOutWhatDidNotLoad(t *testing.T) {
	f := newFixture(t)
	base := "/cp/" + f.h.token(f.nonce) + "/3/"
	for _, path := range []string{"s.css", "h/0", "h/2", CutOffPath} {
		if rec := f.get(t, base+path, nil); rec.Code/100 != 2 || rec.Header().Get("Access-Control-Allow-Origin") != "*" {
			t.Fatalf("%s: %d %v", path, rec.Code, rec.Header())
		}
	}
	obs := f.rec.ByNonce(f.nonce)
	if len(obs) != 4 {
		t.Fatalf("%d records", len(obs))
	}
	if cut := record(t, obs[3]); cut.Type != TypeCutOff || cut.Bit != nil || cut.Catalog != "test-css" || cut.Version != 3 ||
		cut.Path != base+CutOffPath {
		t.Fatalf("cut record: %+v", cut)
	}
	var jsonl bytes.Buffer
	for _, o := range obs {
		line, _ := json.Marshal(o)
		jsonl.Write(line)
		jsonl.WriteByte('\n')
	}
	c := loadCatalog(t)
	hits := HitsFromRecords(jsonl.Bytes(), "test-css", 3)
	if !CutOffFromRecords(jsonl.Bytes(), "test-css", 3) || CutOffFromRecords(jsonl.Bytes(), "test-css", 1) ||
		CutOffFromRecords(jsonl.Bytes(), "other-css", 3) || CutOffFromRecords(nil, "test-css", 3) {
		t.Fatal("CutOffFromRecords does not tell the cut version alone")
	}
	r := DecodeCutOff(c, hits, true)
	if !r.CutOff || r.Bits != "10100" || !r.ControlsLoaded || len(r.Values) != 1 || !r.Values["media.prefers-color-scheme.dark"] {
		t.Fatalf("cut decode: %+v", r)
	}
	// Without the cut, the bits that did not load read: supports.has as false, calibri as installed.
	whole := Decode(c, hits)
	if whole.CutOff || len(whole.Values) != 3 || whole.Values["supports.has"] || !whole.Values["font.local.calibri"] {
		t.Fatalf("decode: %+v", whole)
	}
	if b, _ := json.Marshal(whole); bytes.Contains(b, []byte(`"cutOff"`)) {
		t.Fatalf("a whole set names a cut: %s", b)
	}
}

func TestHandlerRejectsForeignRequests(t *testing.T) {
	f := newFixture(t)
	for _, path := range []string{
		"/cp/" + f.h.token(store.NewID("n")) + "/3/s.css", // nonce never issued
		"/cp/N_UPPER/3/s.css",                             // not a nonce the probes accept
		"/cp/" + f.nonce + "/3/s.css",                     // nonce without its channel tag
		"/cp/" + probe.Token(f.nonce, probe.Tag(testKey, probe.ChannelDNS, f.nonce)) + "/3/s.css", // DNS tag
		"/cp/" + probe.Token(f.nonce, "aaaaaaaaaaaaaaaa") + "/3/s.css",                            // forged tag
		"/cp/" + f.h.token(f.nonce) + "/9/s.css",                                                  // unknown version
		"/cp/" + f.h.token(f.nonce) + "/3/h/5",                                                    // bit outside the catalog
		"/cp/" + f.h.token(f.nonce) + "/3/h/-1",
		"/cp/" + f.h.token(f.nonce) + "/3/h/02",
		"/cp/" + f.h.token(f.nonce) + "/3/x",
		"/cp/" + f.h.token(f.nonce) + "/3/cutoff/1",
		"/cp/" + f.h.token(f.nonce) + "/3/h/cutoff",
		"/cp/" + f.h.token(f.nonce) + "/9/cutoff", // unknown version
		"/cp/" + f.nonce + "/3/cutoff",            // nonce without its channel tag
		"/cp/" + f.h.token(f.nonce),
		"/other/" + f.h.token(f.nonce) + "/3/s.css",
	} {
		if rec := f.get(t, path, nil); rec.Code != http.StatusNotFound {
			t.Errorf("%s: %d", path, rec.Code)
		}
	}
	if got := f.rec.ByNonce(f.nonce); len(got) != 0 {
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
	s, err := f.h.Snippet(f.nonce, 3)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(s, `<link rel="stylesheet" href="`+f.h.StylesheetURL(f.nonce, 3)+`">`) || !strings.Contains(s, `id="ncp4"`) {
		t.Fatalf("snippet: %s", s)
	}
	if _, err := f.h.Snippet(f.nonce, 1); err == nil {
		t.Fatal("snippet for an unknown version")
	}
	if _, err := f.h.Snippet("bad nonce", 3); err == nil {
		t.Fatal("snippet for an unusable nonce")
	}
}

// probeFrame is markup like the probe frame of catalog v1: an <iframe srcdoc> whose escaped
// document links the stylesheet through StylesheetToken.
var probeFrame = `<iframe tabindex="-1" aria-hidden="true" srcdoc="` +
	html.EscapeString(`<!doctype html><link rel="stylesheet" href="`+StylesheetToken+`"><div class="ncp"></div>`) +
	`"></iframe>`

// frameLink returns the stylesheet URL that the probe frame in markup links, unescaped as a
// browser reads it: the srcdoc attribute once, then the frame document's link.
func frameLink(t *testing.T, markup string) string {
	t.Helper()
	_, rest, ok := strings.Cut(markup, `srcdoc="`)
	srcdoc, _, closed := strings.Cut(rest, `"`)
	if !ok || !closed {
		t.Fatalf("no srcdoc attribute in %s", markup)
	}
	doc := html.UnescapeString(srcdoc)
	_, rest, ok = strings.Cut(doc, `href="`)
	href, _, closed := strings.Cut(rest, `"`)
	if !ok || !closed {
		t.Fatalf("no link in the frame document %s", doc)
	}
	return html.UnescapeString(href)
}

// The frame reads the page's stylesheet URL whatever characters it holds: escaped once, a quote
// or an ampersand in it would end the srcdoc attribute or turn into another character.
// The URLs with $ follow review round 4 (css-probes-r4-1): the TypeScript embedMarkup must keep
// $$, $& and $` as they are, as strings.ReplaceAll does, and both sides test the same URLs.
func TestEmbedMarkupEscapesTheURLForTheFrame(t *testing.T) {
	for _, u := range []string{
		"/cp/n_0a1b-2c3d/1/s.css",
		`https://probe.example/c&p/"x"/<y>/'z'&amp;/s.css`,
		"/cp/a1-b2/1/s.css?p=$$",
		"/cp/a1-b2/1/s.css?p=$&",
		"/cp/a1-b2/1/s.css?p=$`",
		"/cp/a1-b2/1/s.css?p=$'",
	} {
		got := EmbedMarkup(probeFrame, u)
		if strings.Contains(got, StylesheetToken) {
			t.Fatalf("token left in %s", got)
		}
		if href := frameLink(t, got); href != u {
			t.Errorf("the frame links %q, want %q (markup %s)", href, u, got)
		}
	}
	if got := EmbedMarkup(`<div class="ncp"></div>`, "/s.css"); got != `<div class="ncp"></div>` {
		t.Errorf("markup without a frame changed: %s", got)
	}
}

func TestSnippetLinksTheStylesheetFromTheProbeFrame(t *testing.T) {
	c := loadCatalog(t)
	c.HTML += probeFrame
	h, err := New(Config{Instance: "web", Catalogs: []*Catalog{c}, Key: testKey}, probe.NewMemoryRecorder())
	if err != nil {
		t.Fatal(err)
	}
	nonce := store.NewID("n")
	s, err := h.Snippet(nonce, c.Version)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(s, StylesheetToken) || frameLink(t, s) != h.StylesheetURL(nonce, c.Version) {
		t.Fatalf("snippet: %s", s)
	}
}

func TestNewValidation(t *testing.T) {
	c := loadCatalog(t)
	rec := probe.NewMemoryRecorder()
	for name, tc := range map[string]struct {
		cfg Config
		rec store.Recorder
	}{
		"no recorder": {Config{Catalogs: []*Catalog{c}, Key: testKey}, nil},
		"no catalogs": {Config{Key: testKey}, rec},
		"bad prefix":  {Config{Catalogs: []*Catalog{c}, Prefix: "cp", Key: testKey}, rec},
		"duplicate":   {Config{Catalogs: []*Catalog{c, c}, Key: testKey}, rec},
		"no key":      {Config{Catalogs: []*Catalog{c}}, rec},
		"short key":   {Config{Catalogs: []*Catalog{c}, Key: []byte("short")}, rec},
	} {
		if _, err := New(tc.cfg, tc.rec); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
