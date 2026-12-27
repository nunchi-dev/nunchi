package cssprobe

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// The versions of the decoding algorithm. DecodeVersion computes either; Decode and DecodeCutOff
// compute the latest, DecodeAlgo.
const (
	// DecodeAlgoV1 is the first version.
	DecodeAlgoV1 = "css-probe-bits-v1"
	// DecodeAlgoV2 is version 1 plus Settled (issue #50): a measurement that loaded more than one
	// interval reads the interval that loaded last.
	DecodeAlgoV2 = "css-probe-bits-v2"
	// DecodeAlgo is the version of Decode and DecodeCutOff.
	DecodeAlgo = DecodeAlgoV2
)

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
	// than one interval, in catalog order: the measured size changed while the client laid out the
	// page, as when Firefox settles a default font late (issue #50). In version 1 each loaded
	// interval reads true in Values, and the measurement has no single value; version 2 reads the
	// interval in Settled. Absent when none did.
	Unstable []string `json:"unstable,omitempty"`
	// Settled (version 2 only) maps each unstable measurement to the id of the interval that
	// loaded last, in the order of the hits (the order the server recorded the loads). A client
	// loads an interval for each layout pass that reaches it, so the last one is the interval of
	// its final layout. That interval reads true in Values and the measurement's other intervals
	// read false. Absent when no measurement is unstable.
	Settled map[string]string `json:"settled,omitempty"`
	// UnknownBits lists loads of bits the catalog does not define.
	UnknownBits []int `json:"unknownBits,omitempty"`
}

// Decode restores the bit set of a session from the bits whose URLs loaded, in the order they
// loaded (repetitions allowed), with the latest version of the algorithm. A bit that did not load
// reads as a condition that does not hold (for a font-local probe, an installed font).
func Decode(c *Catalog, hits []int) Result { return DecodeCutOff(c, hits, false) }

// DecodeCutOff is Decode for a session whose page may have cut the loads off: when cutOff is true, a bit
// that did not load has no known value and is left out of Values. CutOffFromRecords tells whether
// the page did.
func DecodeCutOff(c *Catalog, hits []int, cutOff bool) Result {
	return decode(c, hits, cutOff, DecodeAlgo)
}

// DecodeVersion is DecodeCutOff with the named version of the algorithm, so that a recorded result
// of an older version can be recomputed. Version 1 reads the hits in any order; version 2 reads
// their order only to settle a measurement that loaded more than one interval.
func DecodeVersion(algo string, c *Catalog, hits []int, cutOff bool) (Result, error) {
	if algo != DecodeAlgoV1 && algo != DecodeAlgoV2 {
		return Result{}, fmt.Errorf("cssprobe: unknown decoding algorithm %q", algo)
	}
	return decode(c, hits, cutOff, algo), nil
}

func decode(c *Catalog, hits []int, cutOff bool, algo string) Result {
	loaded := make([]bool, len(c.Bits))
	last := make([]int, len(c.Bits)) // the position of each bit's last load among the hits
	unknown := map[int]bool{}
	for pos, h := range hits {
		if h >= 0 && h < len(loaded) {
			loaded[h] = true
			last[h] = pos
		} else {
			unknown[h] = true
		}
	}
	r := Result{
		Algo:           algo,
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
		if algo == DecodeAlgoV2 && len(r.Unstable) > 0 {
			r.Settled = settle(c, r.Unstable, loaded, last, r.Values)
		}
	}
	for h := range unknown {
		r.UnknownBits = append(r.UnknownBits, h)
	}
	slices.Sort(r.UnknownBits)
	return r
}

// settle maps each unstable measurement to the interval whose last load came last, which then reads
// true in values and the measurement's other intervals false (version 2).
func settle(c *Catalog, unstable []string, loaded []bool, last []int, values map[string]bool) map[string]string {
	settled := map[string]string{}
	for _, g := range unstable {
		final := -1
		for i, b := range c.Bits {
			if b.Role == RoleProbe && b.Kind == KindContainer && b.Group == g && loaded[i] && (final < 0 || last[i] > last[final]) {
				final = i
			}
		}
		if final < 0 {
			continue
		}
		settled[g] = c.Bits[final].ID
		for i, b := range c.Bits {
			if _, ok := values[b.ID]; ok && b.Role == RoleProbe && b.Kind == KindContainer && b.Group == g {
				values[b.ID] = i == final
			}
		}
	}
	return settled
}

// HitsFromRecords returns the bits loaded for one catalog version, from network/css-probes.jsonl
// lines of one session (whole store.Observation lines or bare records), in the order of the lines.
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
