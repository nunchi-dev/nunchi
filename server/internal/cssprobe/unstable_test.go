package cssprobe

import (
	"fmt"
	"slices"
	"strings"
	"testing"
)

// containerCatalog is a catalog with two measurements made of container-query intervals, each
// behind the same control bit, plus a media probe that is not a measurement. The measurements are
// named against the alphabet so that catalog order shows.
func containerCatalog(t *testing.T) *Catalog {
	t.Helper()
	bits := []Bit{
		{ID: "control.background", Role: RoleControl, Kind: "control", Group: "control", OnLoad: true},
		{ID: "control.container", Role: RoleControl, Kind: "control", Group: "control", OnLoad: true},
		{ID: "canary.media", Role: RoleCanary, Kind: "media", Group: "canary", OnLoad: true},
		{ID: "width.outer.0", Role: RoleProbe, Kind: KindContainer, Group: "width.outer", Control: "control.container", OnLoad: true},
		{ID: "width.outer.1", Role: RoleProbe, Kind: KindContainer, Group: "width.outer", Control: "control.container", OnLoad: true},
		{ID: "width.outer.2", Role: RoleProbe, Kind: KindContainer, Group: "width.outer", Control: "control.container", OnLoad: true},
		{ID: "media.dark", Role: RoleProbe, Kind: "media", Group: "media", Control: "control.background", OnLoad: true},
		{ID: "width.inner.0", Role: RoleProbe, Kind: KindContainer, Group: "width.inner", Control: "control.container", OnLoad: true},
		{ID: "width.inner.1", Role: RoleProbe, Kind: KindContainer, Group: "width.inner", Control: "control.container", OnLoad: true},
	}
	var css strings.Builder
	for i := range bits {
		bits[i].Bit = i
		fmt.Fprintf(&css, "#ncp%d{background-image:url(h/%d)}", i, i)
	}
	c := &Catalog{Format: CatalogFormat, Name: "test-container", Version: 1, Bits: bits, Stylesheet: css.String()}
	return c
}

func TestDecodeListsMeasurementsThatLoadedMoreThanOneInterval(t *testing.T) {
	c := containerCatalog(t)
	for name, tc := range map[string]struct {
		hits     []int
		unstable []string
	}{
		"one interval each":           {[]int{0, 1, 4, 8}, nil},
		"two intervals of one":        {[]int{0, 1, 3, 5, 7}, []string{"width.outer"}},
		"two intervals of each":       {[]int{0, 1, 7, 8, 3, 4}, []string{"width.outer", "width.inner"}},
		"every interval of the first": {[]int{0, 1, 3, 4, 5}, []string{"width.outer"}},
		"no interval":                 {[]int{0, 1, 6}, nil},
		"control missing":             {[]int{0, 3, 4, 7, 8}, nil},
		"preloaded":                   {[]int{0, 1, 2, 3, 4, 7, 8}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			r := Decode(c, tc.hits)
			if !slices.Equal(r.Unstable, tc.unstable) {
				t.Fatalf("unstable = %q, want %q (%+v)", r.Unstable, tc.unstable, r)
			}
		})
	}
	// Each loaded interval still reads true: the decoder reports the measurement, it does not pick one.
	r := Decode(c, []int{0, 1, 3, 5})
	if !r.Values["width.outer.0"] || r.Values["width.outer.1"] || !r.Values["width.outer.2"] {
		t.Fatalf("values: %+v", r.Values)
	}
	// A measurement with no loaded control has no values, so it cannot be unstable either.
	if _, ok := Decode(c, []int{0, 3, 4}).Values["width.outer.0"]; ok {
		t.Fatal("interval read without its control")
	}
}
