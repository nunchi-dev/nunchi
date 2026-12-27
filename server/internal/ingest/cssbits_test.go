package ingest

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/cssprobe"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// cssCatalog loads the catalog that the server serves by default (packages/css-probes).
func cssCatalog(t *testing.T) *cssprobe.Catalog {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "packages", "css-probes", "generated", "nunchi-css.v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	c, err := cssprobe.ParseCatalog(data)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// cssLoad is a request to the probe endpoints, as cssprobe records it: a hit of bit, or the
// cut-off URL when bit is negative.
func cssLoad(catalog string, version, bit int) store.Observation {
	typ, b := cssprobe.TypeHit, fmt.Sprintf(`,"bit":%d`, bit)
	if bit < 0 {
		typ, b = cssprobe.TypeCutOff, ""
	}
	data := fmt.Sprintf(`{"type":%q,"instance":"test","catalog":%q,"version":%d%s,"path":"/cp/x","client":"192.0.2.10:51000","proto":"HTTP/2.0","headers":{}}`, typ, catalog, version, b)
	return store.Observation{Kind: probe.KindCSSProbes, Signal: "css.nojs-probes", Data: json.RawMessage(data)}
}

// networkDoc is derived/network.json of the session's bundle once the probe window of its page
// nonces is over, nil when the bundle has none.
func (h *harness) networkDoc(sid string) map[string]any {
	h.t.Helper()
	ctx := context.Background()
	h.now = h.now.Add(12 * time.Minute)
	if _, err := h.svc.RebuildBundle(ctx, sid); err != nil {
		h.t.Fatal(err)
	}
	for _, f := range h.manifest(sid).Files {
		if f.Path != NetworkDerivedPath {
			continue
		}
		data, err := h.st.Blobs().Get(ctx, f.SHA256)
		if err != nil {
			h.t.Fatal(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(data, &doc); err != nil {
			h.t.Fatal(err)
		}
		return doc
	}
	return nil
}

// A payload that says the SDK cut its CSS probes off marks the set as cut off, as the cut-off
// URL does: the page may have gone before that request reached the probe server, or the SDK
// cancelled it (issue #83).
func TestPayloadMarksCSSProbesCutOff(t *testing.T) {
	catalog := cssCatalog(t)
	control := -1
	for _, b := range catalog.Bits {
		if b.ID == "control.background" {
			control = b.Bit
		}
	}
	visit := func(t *testing.T, probes map[string]any) map[string]any {
		h := newHarness(t, func(c *Config) { c.Probes.CSSCatalogs = []*cssprobe.Catalog{catalog} })
		h.openConn(0x0a0a)
		sess := h.session()
		if err := h.st.ObserveNonce(context.Background(), sess.Nonce, cssLoad("nunchi-css", 1, control)); err != nil {
			t.Fatal(err)
		}
		if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), probes: probes}), nil); status != http.StatusOK {
			t.Fatalf("collect %d %s", status, raw)
		}
		return h.networkDoc(sess.SID)
	}
	t.Run("cut off", func(t *testing.T) {
		doc := visit(t, map[string]any{"cssCutOff": 1})
		if at(doc, "values", cssBitsKey, "cutOff") != true {
			t.Errorf("cssBits %v", at(doc, "values", cssBitsKey))
		}
	})
	t.Run("not cut off", func(t *testing.T) {
		doc := visit(t, nil)
		if v := at(doc, "values", cssBitsKey); v == nil || at(doc, "values", cssBitsKey, "cutOff") != nil {
			t.Errorf("cssBits %v", v)
		}
	})
	t.Run("a version the server does not serve", func(t *testing.T) {
		doc := visit(t, map[string]any{"cssCutOff": 9})
		if v := at(doc, "values", cssBitsKey); v == nil || at(doc, "values", cssBitsKey, "cutOff") != nil {
			t.Errorf("cssBits %v", v)
		}
	})
	// A payload that names another session's nonce is refused, and leaves no cut there.
	t.Run("another session's nonce", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.Probes.CSSCatalogs = []*cssprobe.Catalog{catalog} })
		h.openConn(0x0a0a)
		mine, theirs := h.session(), h.session()
		if status, _, _ := h.collect(payload(mine.SID, theirs.Nonce, payloadOpts{payloadID: uuid(1), probes: map[string]any{"cssCutOff": 1}}), nil); status == http.StatusOK {
			t.Fatal("collect took another session's nonce")
		}
		obs, err := h.st.SessionObservations(context.Background(), theirs.SID)
		if err != nil {
			t.Fatal(err)
		}
		for _, o := range obs {
			if strings.Contains(string(o.Data), `"cutoff"`) {
				t.Errorf("the other session has %s", o.Data)
			}
		}
	})
}

// The bundle decodes the session's CSS probe loads into cssBits in derived/network.json, the
// derived value that rule R25 of the analysis reads (docs/proposals/W4-contract.md).
func TestBundleDecodesCSSProbeLoads(t *testing.T) {
	catalog := cssCatalog(t)
	bit := func(id string) int {
		for _, b := range catalog.Bits {
			if b.ID == id {
				return b.Bit
			}
		}
		t.Fatalf("the catalog has no %s", id)
		return 0
	}
	dark, light := bit("media.prefers-color-scheme.dark"), bit("media.prefers-color-scheme.light")
	visit := func(t *testing.T, catalogs []*cssprobe.Catalog, loads ...store.Observation) map[string]any {
		h := newHarness(t, func(c *Config) { c.Probes.CSSCatalogs = catalogs })
		h.openConn(0x0a0a)
		sess := h.session()
		for _, o := range loads {
			if err := h.st.ObserveNonce(context.Background(), sess.Nonce, o); err != nil {
				t.Fatal(err)
			}
		}
		return h.networkDoc(sess.SID)
	}
	served := []*cssprobe.Catalog{catalog}

	t.Run("loads", func(t *testing.T) {
		doc := visit(t, served, cssLoad("nunchi-css", 1, bit("control.background")), cssLoad("nunchi-css", 1, dark))
		if at(doc, "algorithms", cssBitsKey) != cssprobe.DecodeAlgo || at(doc, "algorithms", "ja4") != "ja4-v1" {
			t.Errorf("algorithms %v", doc["algorithms"])
		}
		v, _ := at(doc, "values", cssBitsKey).(map[string]any)
		if v == nil {
			t.Fatalf("values %v", doc["values"])
		}
		if v["algo"] != cssprobe.DecodeAlgo || v["catalog"] != "nunchi-css" || v["version"] != float64(1) || v["preload"] != false || v["cutOff"] != nil {
			t.Errorf("cssBits %v", v)
		}
		if bits, _ := v["bits"].(string); len(bits) != len(catalog.Bits) || bits[dark] != '1' || bits[light] != '0' {
			t.Errorf("bits %q", v["bits"])
		}
		if vals, _ := v["values"].(map[string]any); vals["media.prefers-color-scheme.dark"] != true || vals["media.prefers-color-scheme.light"] != false {
			t.Errorf("values %v", v["values"])
		}
		if !strings.HasPrefix(at(doc, "values", "ja4").(string), "t13") {
			t.Errorf("the connection's values are gone: %v", doc["values"])
		}
	})
	t.Run("cut off", func(t *testing.T) {
		doc := visit(t, served, cssLoad("nunchi-css", 1, bit("control.background")), cssLoad("nunchi-css", 1, -1))
		if at(doc, "values", cssBitsKey, "cutOff") != true {
			t.Errorf("cssBits %v", at(doc, "values", cssBitsKey))
		}
	})
	t.Run("no load", func(t *testing.T) {
		doc := visit(t, served)
		if at(doc, "algorithms", cssBitsKey) != cssprobe.DecodeAlgo || at(doc, "values", cssBitsKey) != nil {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	t.Run("unknown version", func(t *testing.T) {
		doc := visit(t, served, cssLoad("nunchi-css", 9, 0))
		if at(doc, "algorithms", cssBitsKey) != cssprobe.DecodeAlgo || at(doc, "values", cssBitsKey) != nil {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	t.Run("no CSS probes served", func(t *testing.T) {
		doc := visit(t, nil, cssLoad("nunchi-css", 1, 0))
		if at(doc, "algorithms", cssBitsKey) != nil || at(doc, "values", cssBitsKey) != nil {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	// pages opens a second page nonce for the session and records each load on the page that
	// pageOf names, a second apart, so that the loads keep their order in the bundle.
	pages := func(t *testing.T, catalogs []*cssprobe.Catalog, pageOf []int, loads ...store.Observation) map[string]any {
		ctx := context.Background()
		h := newHarness(t, func(c *Config) { c.Probes.CSSCatalogs = catalogs })
		h.openConn(0x0a0a)
		sess := h.session()
		second, err := h.st.IssueNonce(ctx, sess.SID)
		if err != nil {
			t.Fatal(err)
		}
		if nonces, err := h.st.SessionNonces(ctx, sess.SID); err != nil || !slices.Contains(nonces, second) {
			t.Fatalf("the session's nonces %v (%v)", nonces, err)
		}
		nonces := []string{sess.Nonce, second}
		for i, o := range loads {
			h.now = h.now.Add(time.Second)
			if err := h.st.ObserveNonce(ctx, nonces[pageOf[i]], o); err != nil {
				t.Fatal(err)
			}
		}
		return h.networkDoc(sess.SID)
	}
	bitsOf := func(t *testing.T, doc map[string]any) string {
		t.Helper()
		bits, _ := at(doc, "values", cssBitsKey, "bits").(string)
		if len(bits) != len(catalog.Bits) {
			t.Fatalf("cssBits %v", at(doc, "values", cssBitsKey))
		}
		return bits
	}
	// A visitor that opens two pages of the site loads probes from both: one bit string.
	t.Run("two pages", func(t *testing.T) {
		doc := pages(t, served, []int{0, 1, 1},
			cssLoad("nunchi-css", 1, bit("control.background")), cssLoad("nunchi-css", 1, dark), cssLoad("nunchi-css", 1, bit("control.font")))
		bits := bitsOf(t, doc)
		if bits[bit("control.background")] != '1' || bits[bit("control.font")] != '1' || bits[dark] != '1' || bits[light] != '0' {
			t.Errorf("bits %q", bits)
		}
		if at(doc, "values", cssBitsKey, "cutOff") != nil {
			t.Errorf("cssBits %v", at(doc, "values", cssBitsKey))
		}
	})
	t.Run("cut off on the other page", func(t *testing.T) {
		doc := pages(t, served, []int{0, 1}, cssLoad("nunchi-css", 1, bit("control.background")), cssLoad("nunchi-css", 1, -1))
		if at(doc, "values", cssBitsKey, "cutOff") != true {
			t.Errorf("cssBits %v", at(doc, "values", cssBitsKey))
		}
	})
	// The server serves two versions of the catalog while it moves to the newer one.
	v2 := *catalog
	v2.Version = 2
	both := []*cssprobe.Catalog{catalog, &v2}
	t.Run("other version left out", func(t *testing.T) {
		doc := pages(t, both, []int{0, 1}, cssLoad("nunchi-css", 1, bit("control.background")), cssLoad("nunchi-css", 2, dark))
		if at(doc, "values", cssBitsKey, "version") != float64(1) {
			t.Errorf("cssBits %v", at(doc, "values", cssBitsKey))
		}
		if bits := bitsOf(t, doc); bits[bit("control.background")] != '1' || bits[dark] != '0' {
			t.Errorf("bits %q", bits)
		}
	})
	t.Run("first load picks the version", func(t *testing.T) {
		doc := pages(t, both, []int{1, 0}, cssLoad("nunchi-css", 2, dark), cssLoad("nunchi-css", 1, bit("control.background")))
		if at(doc, "values", cssBitsKey, "version") != float64(2) {
			t.Errorf("cssBits %v", at(doc, "values", cssBitsKey))
		}
		if bits := bitsOf(t, doc); bits[bit("control.background")] != '0' || bits[dark] != '1' {
			t.Errorf("bits %q", bits)
		}
	})
	// A session with no connection has derived/network.json only for its CSS probe loads, and
	// lists no network fingerprint that has nothing to compute from.
	t.Run("no connection", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.Probes.CSSCatalogs = served })
		sess := h.session()
		if err := h.st.ObserveNonce(context.Background(), sess.Nonce, cssLoad("nunchi-css", 1, 0)); err != nil {
			t.Fatal(err)
		}
		doc := h.networkDoc(sess.SID)
		algorithms, _ := doc["algorithms"].(map[string]any)
		if len(algorithms) != 1 || algorithms[cssBitsKey] != cssprobe.DecodeAlgo || at(doc, "values", cssBitsKey) == nil {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	// The report still reads the connection's values beside the cssBits object.
	t.Run("report", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.Probes.CSSCatalogs = served })
		h.openConn(0x0a0a)
		sess := h.session()
		if err := h.st.ObserveNonce(context.Background(), sess.Nonce, cssLoad("nunchi-css", 1, 0)); err != nil {
			t.Fatal(err)
		}
		if at(h.networkDoc(sess.SID), "values", cssBitsKey) == nil {
			t.Fatal("no cssBits")
		}
		ev, err := h.svc.evidence(context.Background(), h.manifest(sess.SID))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(ev.derived["ja4"], "t13") || ev.derived[cssBitsKey] != "" {
			t.Errorf("the report reads %v", ev.derived)
		}
	})
}
