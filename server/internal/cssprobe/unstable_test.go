package cssprobe

import (
	"fmt"
	"maps"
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
	// Version 1: each loaded interval still reads true; the decoder reports the measurement and
	// does not pick one.
	r, err := DecodeVersion(DecodeAlgoV1, c, []int{0, 1, 3, 5}, false)
	if err != nil {
		t.Fatal(err)
	}
	if !r.Values["width.outer.0"] || r.Values["width.outer.1"] || !r.Values["width.outer.2"] || r.Settled != nil {
		t.Fatalf("version 1: %+v", r)
	}
	// A measurement with no loaded control has no values, so it cannot be unstable either.
	if _, ok := Decode(c, []int{0, 3, 4}).Values["width.outer.0"]; ok {
		t.Fatal("interval read without its control")
	}
}

// Issue #50: version 2 reads the interval that loaded last, in the order of the hits, and reads the
// measurement's other intervals false.
func TestDecodeSettlesOnTheIntervalThatLoadedLast(t *testing.T) {
	c := containerCatalog(t)
	for name, tc := range map[string]struct {
		hits    []int
		settled map[string]string
	}{
		"later interval last":   {[]int{0, 1, 3, 5}, map[string]string{"width.outer": "width.outer.2"}},
		"earlier interval last": {[]int{0, 1, 5, 3}, map[string]string{"width.outer": "width.outer.0"}},
		"repeated load counts where it last came": {
			[]int{0, 1, 3, 5, 7, 8, 3}, map[string]string{"width.outer": "width.outer.0", "width.inner": "width.inner.1"},
		},
		"three intervals": {[]int{0, 1, 4, 5, 3}, map[string]string{"width.outer": "width.outer.0"}},
		"stable":          {[]int{0, 1, 4, 8}, nil},
	} {
		t.Run(name, func(t *testing.T) {
			r := Decode(c, tc.hits)
			if r.Algo != DecodeAlgoV2 || !maps.Equal(r.Settled, tc.settled) {
				t.Fatalf("algo %s, settled = %v, want %v", r.Algo, r.Settled, tc.settled)
			}
			for g, id := range tc.settled {
				for _, b := range c.Bits {
					if b.Group == g && b.Kind == KindContainer {
						if v, ok := r.Values[b.ID]; ok && v != (b.ID == id) {
							t.Fatalf("%s reads %v with %s settled", b.ID, v, id)
						}
					}
				}
			}
			v1, err := DecodeVersion(DecodeAlgoV1, c, tc.hits, false)
			if err != nil {
				t.Fatal(err)
			}
			if r.Bits != v1.Bits || !slices.Equal(r.Unstable, v1.Unstable) {
				t.Fatalf("bits or unstable differ from version 1: %+v, %+v", r, v1)
			}
		})
	}
	// A cut-off set settles alike, and an interval that did not load stays out of the values.
	r := DecodeCutOff(c, []int{0, 1, 5, 3}, true)
	if r.Settled["width.outer"] != "width.outer.0" || r.Values["width.outer.2"] {
		t.Fatalf("cut off: %+v", r)
	}
	if _, ok := r.Values["width.outer.1"]; ok {
		t.Fatalf("cut off: an interval that did not load has a value: %+v", r.Values)
	}
	if _, err := DecodeVersion("css-probe-bits-v9", c, nil, false); err == nil {
		t.Fatal("an unknown algorithm was accepted")
	}
}
