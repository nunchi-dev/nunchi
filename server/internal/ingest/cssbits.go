package ingest

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"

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

// recordCSSCutOff records the cutoff load that a payload's probes.cssCutOff tells of under the
// payload's nonce (cssprobe.PayloadCutOff), before the payload claims it: while the nonce is still
// open, as the request to the cut-off URL would have been, so the seal reads it. A nonce that is
// closed or used already takes nothing, which is right: only the payload that uses the nonce tells
// of its loads. A version the server does not serve is ignored.
func (s *Service) recordCSSCutOff(ctx context.Context, p *contract.CollectPayload, at time.Time) {
	// admitPayload has checked that the nonce is the payload's own session's: a payload that names
	// another session's nonce is refused before it comes here.
	if p.Probes == nil || p.Probes.CSSCutOff == 0 {
		return
	}
	obs, ok, err := cssprobe.PayloadCutOff(s.cfg.Probes.CSSCatalogs, p.Probes.CSSCutOff, cmp.Or(s.cfg.Probes.Instance, "ingest"), at)
	if err == nil && ok {
		err = s.st.ObserveNonce(ctx, p.Nonce, obs)
	}
	switch {
	case err == nil:
	case errors.Is(err, store.ErrNonceClosed), errors.Is(err, store.ErrNonceFull), errors.Is(err, store.ErrSessionFull):
		s.log.Debug("payload's CSS cut-off not recorded", "sid", p.SID, "err", err)
	default:
		s.log.Warn("record the payload's CSS cut-off", "sid", p.SID, "err", err)
	}
}
