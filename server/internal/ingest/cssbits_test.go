package ingest

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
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
