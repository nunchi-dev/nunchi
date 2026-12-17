package ingest

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/cssprobe"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

var updateCSSBundles = flag.Bool("update-css-bundles", false, "rewrite the CSS probe bundles of analysis/tests/bundles")

// cssBundleDir holds bundles that this server sealed, for the analysis tests of rule R25
// (analysis/tests/test_r25_bundles.py): Go writes cssBits, Python reads it.
var cssBundleDir = filepath.Join("..", "..", "..", "analysis", "tests", "bundles")

// cssBundles are the sessions of those bundles: the page loads the CSS probes of a light colour
// scheme, and its JavaScript says light or dark.
var cssBundles = []struct {
	name   string
	jsDark bool
}{
	{"r25-light", false},
	{"r25-dark", true},
}

// The bundles under analysis/tests/bundles are this server's: their derived/network.json holds the
// cssBits that the server writes today for the loads of their network/css-probes.jsonl, the same
// that a new session with those loads gets. Run with -update-css-bundles to write them again after
// a change of what the server seals.
func TestCSSProbeBundleFixtures(t *testing.T) {
	catalog := cssCatalog(t)
	served := []*cssprobe.Catalog{catalog}
	for _, tc := range cssBundles {
		t.Run(tc.name, func(t *testing.T) {
			ctx := context.Background()
			// Fixed ids and signing key: sealing the bundle again rewrites only what changed.
			t.Cleanup(store.SetIDSource(&fixedBits{seed: "nunchi-test-bundle " + tc.name}))
			signer := bundle.NewSigner(ed25519.NewKeyFromSeed(seedOf("nunchi-test-bundle signer")))
			h := newHarness(t, func(c *Config) { c.Probes.CSSCatalogs, c.Signer = served, signer })
			h.signer = signer
			h.openConn(0x0a0a)
			sess := h.session()
			for _, id := range []string{"control.background", "control.font", "media.prefers-color-scheme.light"} {
				if err := h.st.ObserveNonce(ctx, sess.Nonce, cssLoad("nunchi-css", 1, catalogBit(t, catalog, id))); err != nil {
					t.Fatal(err)
				}
			}
			media := record("css.media-queries", map[string]any{"matches": map[string]any{
				"(prefers-color-scheme: light)": !tc.jsDark, "(prefers-color-scheme: dark)": tc.jsDark,
			}})
			if status, _, raw := h.collect(payloadWith(sess.SID, sess.Nonce, uuid(1), []map[string]any{media}), nil); status != 200 {
				t.Fatalf("collect: %d %s", status, raw)
			}
			fresh := at(h.networkDoc(sess.SID), "values", cssBitsKey)
			if fresh == nil {
				t.Fatal("the bundle has no cssBits")
			}
			dir := filepath.Join(cssBundleDir, tc.name)
			if *updateCSSBundles {
				if err := os.RemoveAll(dir); err != nil {
					t.Fatal(err)
				}
				if err := bundle.ExportDir(ctx, h.manifest(sess.SID), h.st.Blobs(), dir); err != nil {
					t.Fatal(err)
				}
			}

			var stored map[string]any
			readJSON(t, filepath.Join(dir, filepath.FromSlash(NetworkDerivedPath)), &stored)
			want := at(stored, "values", cssBitsKey)
			if !reflect.DeepEqual(fresh, want) {
				t.Errorf("a new session gets cssBits\n%v\nthe bundle holds\n%v\n(run go test -run TestCSSProbeBundleFixtures -update-css-bundles)", fresh, want)
			}
			// The bundle's own loads decode to its cssBits.
			loads, err := os.ReadFile(filepath.Join(dir, "network", "css-probes.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			var obs []store.Observation
			for _, line := range bytes.Split(bytes.TrimSpace(loads), []byte("\n")) {
				var o store.Observation
				if err := json.Unmarshal(line, &o); err != nil || o.Kind != probe.KindCSSProbes {
					t.Fatalf("network/css-probes.jsonl: %s (%v)", line, err)
				}
				obs = append(obs, o)
			}
			algo, value := cssBits(served, obs)
			var decoded any
			data, _ := json.Marshal(value)
			_ = json.Unmarshal(data, &decoded)
			if algo != at(stored, "algorithms", cssBitsKey) || !reflect.DeepEqual(decoded, want) {
				t.Errorf("the bundle's loads decode to %s %v, it holds %v %v", algo, decoded, at(stored, "algorithms", cssBitsKey), want)
			}
		})
	}
}

func catalogBit(t *testing.T, c *cssprobe.Catalog, id string) int {
	t.Helper()
	for _, b := range c.Bits {
		if b.ID == id {
			return b.Bit
		}
	}
	t.Fatalf("the catalog has no %s", id)
	return 0
}

func readJSON(t *testing.T, path string, v any) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, v); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
}

// fixedBits is a reproducible stand-in for crypto/rand: SHA-256 of the seed and a counter.
type fixedBits struct {
	mu   sync.Mutex
	seed string
	n    uint64
	buf  []byte
}

func (f *fixedBits) Read(p []byte) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for len(f.buf) < len(p) {
		block := sha256.Sum256(binary.BigEndian.AppendUint64([]byte(f.seed), f.n))
		f.n++
		f.buf = append(f.buf, block[:]...)
	}
	n := copy(p, f.buf)
	f.buf = f.buf[n:]
	return n, nil
}

func seedOf(s string) []byte {
	sum := sha256.Sum256([]byte(s))
	return sum[:]
}
