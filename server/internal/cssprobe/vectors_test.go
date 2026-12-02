package cssprobe

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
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
		Catalog string `json:"catalog"`
		Version int    `json:"version"`
		Vectors []struct {
			Name   string          `json:"name"`
			Hits   []int           `json:"hits"`
			Result json.RawMessage `json:"result"`
		} `json:"vectors"`
	}
	if err := json.Unmarshal(vectorBytes, &file); err != nil {
		t.Fatal(err)
	}
	if file.Catalog != c.Name || file.Version != c.Version || len(file.Vectors) == 0 {
		t.Fatalf("vectors for %s v%d, catalog %s v%d", file.Catalog, file.Version, c.Name, c.Version)
	}
	for _, v := range file.Vectors {
		got, err := json.Marshal(Decode(c, v.Hits))
		if err != nil {
			t.Fatal(err)
		}
		var gotAny, wantAny any
		_ = json.Unmarshal(got, &gotAny)
		_ = json.Unmarshal(v.Result, &wantAny)
		if !reflect.DeepEqual(gotAny, wantAny) {
			t.Errorf("%s: Go decoded\n%s\nTypeScript expects\n%s", v.Name, got, v.Result)
		}
	}
}
