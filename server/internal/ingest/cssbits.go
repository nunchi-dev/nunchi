package ingest

import (
	"encoding/json"
	"slices"

	"github.com/nunchi-dev/nunchi/server/internal/cssprobe"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// cssBitsKey is the registry derived name of css.nojs-probes: the session's CSS probe loads,
// decoded, in derived/network.json. Rule R25 of the analysis pipeline reads it.
const cssBitsKey = "cssBits"

// cssBits decodes the session's CSS probe loads (network/css-probes.jsonl) for derived/network.json
// with cssprobe.DecodeCutOff (docs/proposals/W4-contract.md, "Derived values").
//
// algo is empty when the server serves no CSS probes: derived/network.json then lists no cssBits.
// Otherwise it is cssprobe.DecodeAlgo, and value is nil when there is nothing to decode: no load,
// or loads of a catalog version the server does not serve.
//
// The loads are decoded for the catalog and version of the first load, as the css.nojs-probes
// record in network/signals.jsonl names them (serverRecords): the hits of every page nonce of
// the session for that version, cut off when any page cut its loads off. Loads of another version,
// from a page opened before the server took a newer catalog, are left out.
func cssBits(catalogs []*cssprobe.Catalog, loads []store.Observation) (algo string, value *cssprobe.Result) {
	if len(catalogs) == 0 {
		return "", nil
	}
	if len(loads) == 0 {
		return cssprobe.DecodeAlgo, nil
	}
	var first struct {
		Catalog string `json:"catalog"`
		Version int    `json:"version"`
	}
	if json.Unmarshal(loads[0].Data, &first) != nil {
		return cssprobe.DecodeAlgo, nil
	}
	i := slices.IndexFunc(catalogs, func(c *cssprobe.Catalog) bool { return c.Name == first.Catalog && c.Version == first.Version })
	if i < 0 {
		return cssprobe.DecodeAlgo, nil
	}
	c := catalogs[i]
	var hits []int
	cutOff := false
	// One observation at a time: the parsers split their input at line feeds.
	for _, o := range loads {
		if o.Kind != probe.KindCSSProbes {
			continue
		}
		hits = append(hits, cssprobe.HitsFromRecords(o.Data, c.Name, c.Version)...)
		cutOff = cutOff || cssprobe.CutOffFromRecords(o.Data, c.Name, c.Version)
	}
	r := cssprobe.DecodeCutOff(c, hits, cutOff)
	return cssprobe.DecodeAlgo, &r
}
