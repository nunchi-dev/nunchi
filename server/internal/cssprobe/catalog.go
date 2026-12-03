package cssprobe

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

// CatalogFormat is the catalog file format this package reads.
const CatalogFormat = 1

// Bit roles.
const (
	RoleProbe   = "probe"
	RoleControl = "control"
	RoleCanary  = "canary"
)

// KindContainer is the kind of the bits of a measurement: container queries that split a measured
// size into intervals, one bit each, so a client loads one of them (one-hot).
const KindContainer = "container"

// Catalog is a CSS probe catalog as emitted by @nunchi/css-probes (catalog/*.json).
type Catalog struct {
	Format    int    `json:"format"`
	Name      string `json:"catalog"`
	Version   int    `json:"version"`
	Generator string `json:"generator"`
	Bits      []Bit  `json:"bits"`
	// Stylesheet is the probe stylesheet; bit n loads the relative URL h/<n>.
	Stylesheet string `json:"stylesheet"`
	// HTML is the markup the stylesheet's selectors expect in the page.
	HTML string `json:"html"`
}

// Bit is one probe condition.
type Bit struct {
	Bit  int    `json:"bit"`
	ID   string `json:"id"`
	Role string `json:"role"`
	// Kind is the mechanism: media, supports, container, font-local, image-set, ...
	Kind  string `json:"kind"`
	Group string `json:"group"`
	// Condition is the CSS condition exactly as written in the stylesheet: a media query, supports
	// condition, container query, image-set candidate, or for font probes the local() sources
	// tried before the URL, for example local("Yu Gothic Regular"),local("YuGothic-Regular").
	Condition string `json:"condition"`
	// OnLoad is the value of Condition when the URL loads: true for most mechanisms, false for
	// fallback chains such as @font-face src: local(...), url(...), which load when the local
	// font is missing.
	OnLoad bool `json:"onLoad"`
	// Control is the id of the control bit that must load for this bit to be interpretable (a
	// background image for most bits, a web font for font probes).
	Control string `json:"control"`
}

// ParseCatalog parses and validates a catalog.
func ParseCatalog(b []byte) (*Catalog, error) {
	var c Catalog
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, fmt.Errorf("cssprobe: catalog: %w", err)
	}
	if c.Format != CatalogFormat {
		return nil, fmt.Errorf("cssprobe: catalog format %d, want %d", c.Format, CatalogFormat)
	}
	if c.Name == "" || c.Version < 1 {
		return nil, errors.New("cssprobe: catalog needs a name and a version >= 1")
	}
	if len(c.Bits) == 0 {
		return nil, errors.New("cssprobe: catalog has no bits")
	}
	ids := make(map[string]bool, len(c.Bits))
	roles := map[string]int{}
	for i, b := range c.Bits {
		if b.Bit != i {
			return nil, fmt.Errorf("cssprobe: bit %d listed at position %d", b.Bit, i)
		}
		if b.ID == "" || ids[b.ID] {
			return nil, fmt.Errorf("cssprobe: missing or duplicate id %q", b.ID)
		}
		ids[b.ID] = true
		switch b.Role {
		case RoleProbe, RoleControl, RoleCanary:
			roles[b.Role]++
		default:
			return nil, fmt.Errorf("cssprobe: bit %d has role %q", i, b.Role)
		}
		if !strings.Contains(c.Stylesheet, "url(h/"+strconv.Itoa(i)+")") {
			return nil, fmt.Errorf("cssprobe: stylesheet never loads bit %d (%s)", i, b.ID)
		}
	}
	if roles[RoleControl] == 0 || roles[RoleCanary] == 0 {
		return nil, errors.New("cssprobe: catalog needs at least one control and one canary bit")
	}
	for _, b := range c.Bits {
		if b.Control == "" {
			continue
		}
		i := slices.IndexFunc(c.Bits, func(x Bit) bool { return x.ID == b.Control })
		if i < 0 || c.Bits[i].Role != RoleControl {
			return nil, fmt.Errorf("cssprobe: bit %s depends on %q, which is not a control bit", b.ID, b.Control)
		}
	}
	return &c, nil
}
