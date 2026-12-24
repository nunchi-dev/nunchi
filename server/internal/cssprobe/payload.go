package cssprobe

import (
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// SourcePayload is the Source of a cutoff record that ingest made from a payload.
const SourcePayload = "payload"

// PayloadCutOff returns the cutoff observation for a payload whose probes.cssCutOff says that the
// SDK cut the loads of catalog version off (issue #83), received at a time. The page also loads
// the version's cut-off URL, but the SDK gives that request two round trips of the stylesheet
// and then cancels it, and the store takes nothing under the nonce once the payload has used it:
// the payload's own word is the record that always arrives. It is recorded like that request
// (TypeCutOff), with Source SourcePayload and no request fields, so CutOffFromRecords and the
// analysis pipeline read it alike. ok is false when no catalog of catalogs has that version.
func PayloadCutOff(catalogs []*Catalog, version int, instance string, at time.Time) (obs store.Observation, ok bool, err error) {
	for _, c := range catalogs {
		if c.Version != version {
			continue
		}
		rec := Record{Type: TypeCutOff, Instance: instance, Catalog: c.Name, Version: c.Version, Headers: map[string]string{}, Source: SourcePayload}
		obs, err = probe.Observe(probe.KindCSSProbes, probe.SignalCSSProbe, at, "", "", rec)
		return obs, err == nil, err
	}
	return store.Observation{}, false, nil
}
