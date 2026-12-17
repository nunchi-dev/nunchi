package cssprobe

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// generatedDir holds the catalog and decode vectors emitted by @nunchi/css-probes.
var generatedDir = filepath.Join("..", "..", "..", "packages", "css-probes", "generated")

// The TypeScript package and this package implement the same decoder; the vectors it emits pin
// the expected results, so both must agree bit for bit.
func TestDecodeMatchesTypeScriptVectors(t *testing.T) {
	catalogBytes, err := os.ReadFile(filepath.Join(generatedDir, "nunchi-css.v1.json"))
	if errors.Is(err, fs.ErrNotExist) {
		t.Skip("packages/css-probes/generated is not present (module used outside the repository)")
	}
	if err != nil {
		t.Fatal(err)
	}
	c, err := ParseCatalog(catalogBytes)
	if err != nil {
		t.Fatalf("generated catalog: %v", err)
	}
	vectorBytes, err := os.ReadFile(filepath.Join(generatedDir, "nunchi-css.v1.vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Catalog    string `json:"catalog"`
		Version    int    `json:"version"`
		CutOffPath string `json:"cutOffPath"`
		Vectors    []struct {
			Name   string          `json:"name"`
			Hits   []int           `json:"hits"`
			CutOff bool            `json:"cutOff"`
			Algo   string          `json:"algo"`
			Result json.RawMessage `json:"result"`
		} `json:"vectors"`
	}
	if err := json.Unmarshal(vectorBytes, &file); err != nil {
		t.Fatal(err)
	}
	if file.Catalog != c.Name || file.Version != c.Version || len(file.Vectors) == 0 {
		t.Fatalf("vectors for %s v%d, catalog %s v%d", file.Catalog, file.Version, c.Name, c.Version)
	}
	// The SDK loads the cut-off URL that the TypeScript package names; the handler must answer it.
	if file.CutOffPath != CutOffPath {
		t.Errorf("the TypeScript package names the cut-off path %q, the handler answers %q", file.CutOffPath, CutOffPath)
	}
	algos := map[string]bool{}
	for _, v := range file.Vectors {
		algos[v.Algo] = true
		r, err := DecodeVersion(v.Algo, c, v.Hits, v.CutOff)
		if err != nil {
			t.Fatalf("%s: %v", v.Name, err)
		}
		got, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		var gotAny, wantAny any
		_ = json.Unmarshal(got, &gotAny)
		_ = json.Unmarshal(v.Result, &wantAny)
		if !reflect.DeepEqual(gotAny, wantAny) {
			t.Errorf("%s (%s): Go decoded\n%s\nTypeScript expects\n%s", v.Name, v.Algo, got, v.Result)
		}
	}
	// Every version the server can recompute is pinned, the latest included.
	if !algos[DecodeAlgoV1] || !algos[DecodeAlgoV2] || !algos[DecodeAlgo] {
		t.Errorf("the vectors pin %v, want %s and %s", algos, DecodeAlgoV1, DecodeAlgoV2)
	}
}

// The TypeScript generator writes its STYLESHEET_URL_TOKEN where the probe frame links the
// stylesheet, and Snippet replaces StylesheetToken: both must name the same token.
func TestGeneratedCatalogLinksTheFrameThroughTheToken(t *testing.T) {
	b, err := os.ReadFile(filepath.Join(generatedDir, "nunchi-css.v1.json"))
	if errors.Is(err, fs.ErrNotExist) {
		t.Skip("packages/css-probes/generated is not present (module used outside the repository)")
	}
	if err != nil {
		t.Fatal(err)
	}
	c, err := ParseCatalog(b)
	if err != nil {
		t.Fatal(err)
	}
	if n := strings.Count(c.HTML, StylesheetToken); n != 1 {
		t.Fatalf("the generated markup holds %d stylesheet tokens, want 1", n)
	}
	const u = "/cp/n_0a1b-2c3d/1/s.css"
	if href := frameLink(t, EmbedMarkup(c.HTML, u)); href != u {
		t.Fatalf("the generated probe frame links %q, want %q", href, u)
	}
}
