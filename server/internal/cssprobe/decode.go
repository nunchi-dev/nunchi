package cssprobe

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// DecodeAlgo is the version of Decode.
const DecodeAlgo = "css-probe-bits-v1"

// Result is the bit set restored from the loads of one session. It is a derived value: recompute
// it from network/css-probes.jsonl and the catalog.
type Result struct {
	Algo    string `json:"algo"`
	Catalog string `json:"catalog"`
	Version int    `json:"version"`
	// Bits has one character per catalog bit, '1' when its URL loaded.
	Bits   string `json:"bits"`
	Loaded int    `json:"loaded"`
	// ControlsLoaded reports that every control bit loaded: the client applied the stylesheet
	// and loads remote resources, so a missing load means a false condition.
	ControlsLoaded bool `json:"controlsLoaded"`
	// CanaryHits lists canary bits that loaded although their conditions never hold.
	CanaryHits []string `json:"canaryHits"`
	// AllBits reports that every bit loaded.
	AllBits bool `json:"allBits"`
	// CutOff reports that the page cut the loads off before they were over (issue #83): the SDK
	// takes the probes off the page after its time limit and then loads the version's cut URL
	// (TypeCutOff). A bit that did not load may then have been cut off instead of false, so Values
	// holds only the probes whose URL loaded. Absent when the loads were not cut off.
	CutOff bool `json:"cutOff,omitempty"`
	// Preload reports unconditional loading: a canary loaded, so the bits say nothing about the
	// conditions.
	Preload bool `json:"preload"`
	// Values maps probe ids to the value of their condition, for the probes whose control bit
	// loaded (every control when a bit names none) and, when CutOff, whose own URL loaded too. It is
	// empty when preloading was detected.
	Values map[string]bool `json:"values,omitempty"`
	// Unstable lists the measurements (groups of KindContainer probes, one-hot) that loaded more
	// than one interval, in catalog order. Each loaded interval still reads true in Values, but
	// the measurement has no single value: the measured size changed while the client laid out
	// the page, as when Firefox settles a default font late. Absent when none did.
	Unstable []string `json:"unstable,omitempty"`
	// UnknownBits lists loads of bits the catalog does not define.
	UnknownBits []int `json:"unknownBits,omitempty"`
}

// Decode restores the bit set of a session from the bits whose URLs loaded (in any order, with
// repetitions). A bit that did not load reads as a condition that does not hold (for a font-local
// probe, an installed font).
func Decode(c *Catalog, hits []int) Result { return DecodeCutOff(c, hits, false) }

// DecodeCutOff is Decode for a session whose page may have cut the loads off: when cutOff is true, a bit
// that did not load has no known value and is left out of Values. CutOffFromRecords tells whether
// the page did.
func DecodeCutOff(c *Catalog, hits []int, cutOff bool) Result {
	loaded := make([]bool, len(c.Bits))
	unknown := map[int]bool{}
	for _, h := range hits {
		if h >= 0 && h < len(loaded) {
			loaded[h] = true
		} else {
			unknown[h] = true
		}
	}
	r := Result{
		Algo:           DecodeAlgo,
		Catalog:        c.Name,
		Version:        c.Version,
		ControlsLoaded: true,
		CanaryHits:     []string{},
		AllBits:        true,
		CutOff:         cutOff,
	}
	var bits strings.Builder
	for i, b := range c.Bits {
		if loaded[i] {
			bits.WriteByte('1')
			r.Loaded++
		} else {
			bits.WriteByte('0')
			r.AllBits = false
		}
		switch b.Role {
		case RoleControl:
			r.ControlsLoaded = r.ControlsLoaded && loaded[i]
		case RoleCanary:
			if loaded[i] {
				r.CanaryHits = append(r.CanaryHits, b.ID)
			}
		}
	}
	r.Bits = bits.String()
	r.Preload = len(r.CanaryHits) > 0
	if !r.Preload {
		intervals := map[string]int{} // loaded intervals per measurement
		var groups []string           // the measurements in catalog order
		for i, b := range c.Bits {
			if b.Role != RoleProbe || !controlLoaded(c, loaded, b, r.ControlsLoaded) || (cutOff && !loaded[i]) {
				continue
			}
			if r.Values == nil {
				r.Values = map[string]bool{}
			}
			r.Values[b.ID] = loaded[i] == b.OnLoad
			if b.Kind == KindContainer {
				n, seen := intervals[b.Group]
				if !seen {
					groups = append(groups, b.Group)
				}
				if loaded[i] {
					n++
				}
				intervals[b.Group] = n
			}
		}
		for _, g := range groups {
			if intervals[g] > 1 {
				r.Unstable = append(r.Unstable, g)
			}
		}
	}
	for h := range unknown {
		r.UnknownBits = append(r.UnknownBits, h)
	}
	slices.Sort(r.UnknownBits)
	return r
}

// HitsFromRecords returns the bits loaded for one catalog version, from network/css-probes.jsonl
// lines of one session (whole store.Observation lines or bare records).
func HitsFromRecords(jsonl []byte, catalog string, version int) []int {
	var hits []int
	for _, line := range bytes.Split(jsonl, []byte("\n")) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var r Record
		if json.Unmarshal(probe.Data(line), &r) != nil || r.Type != TypeHit || r.Bit == nil {
			continue
		}
		if r.Catalog == catalog && r.Version == version {
			hits = append(hits, *r.Bit)
		}
	}
	return hits
}

// CutOffFromRecords reports whether the page cut the loads of one catalog version off, from
// network/css-probes.jsonl lines of one session: whether its cut-off URL was requested.
func CutOffFromRecords(jsonl []byte, catalog string, version int) bool {
	for _, line := range bytes.Split(jsonl, []byte("\n")) {
		var r Record
		if json.Unmarshal(probe.Data(line), &r) == nil && r.Type == TypeCutOff && r.Catalog == catalog && r.Version == version {
			return true
		}
	}
	return false
}

// controlLoaded reports whether the control bit b depends on loaded; without a named control,
// every control must have loaded.
func controlLoaded(c *Catalog, loaded []bool, b Bit, all bool) bool {
	if b.Control == "" {
		return all
	}
	for i, x := range c.Bits {
		if x.ID == b.Control {
			return loaded[i]
		}
	}
	return false
}
