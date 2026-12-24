package cssprobe

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// Catalog version 2 is version 1 and, after it, measure.layout-unit: the server loads it like any
// catalog, every bit of version 1 keeps its number and id, and the new measurement decodes.
func TestCatalogV2(t *testing.T) {
	load := func(name string) *Catalog {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(generatedDir, name))
		if errors.Is(err, fs.ErrNotExist) {
			t.Skip("packages/css-probes/generated is not present (module used outside the repository)")
		}
		if err != nil {
			t.Fatal(err)
		}
		c, err := ParseCatalog(data)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	v1, v2 := load("nunchi-css.v1.json"), load("nunchi-css.v2.json")
	if v2.Name != v1.Name || v2.Version != 2 || len(v2.Bits) != len(v1.Bits)+3 {
		t.Fatalf("v2 %s %d with %d bits", v2.Name, v2.Version, len(v2.Bits))
	}
	if !reflect.DeepEqual(v2.Bits[:len(v1.Bits)], v1.Bits) {
		t.Error("v2 changes a bit of v1")
	}
	bit := func(id string) int {
		for _, b := range v2.Bits {
			if b.ID == id {
				return b.Bit
			}
		}
		t.Fatalf("v2 has no %s", id)
		return -1
	}
	r := Decode(v2, []int{bit("control.background"), bit("measure.layout-unit.63.5-64.5")})
	if r.Values["measure.layout-unit.63.5-64.5"] != true || r.Values["measure.layout-unit.lt-63.5"] != false || len(r.Unstable) != 0 {
		t.Errorf("values %v, unstable %v", r.Values, r.Unstable)
	}
}
