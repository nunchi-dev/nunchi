package ingest

import (
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/stun"
)

// natMappingKey is the registry derived name of media.ice on the server side: the NAT mapping
// behaviour that the session's STUN and TURN requests show, in derived/network.json.
const natMappingKey = "natMapping"

// natMapping classifies the session's STUN and TURN observations (network/stun.jsonl) for
// derived/network.json with stun.ClassifyMapping (docs/proposals/W4-contract.md, "Derived
// values"): one verdict for each transport and client address family.
//
// algo is empty when the server runs no STUN probe: derived/network.json then lists no
// natMapping. Otherwise it is stun.MappingAlgo, and value is nil when no observation gives a
// mapping (no request reached the probe, or only failed TURN authentications). The observations
// of every page nonce of the session count, in their order.
func natMapping(stunProbe bool, obs []store.Observation) (algo string, value []stun.MappingVerdict) {
	if !stunProbe {
		return "", nil
	}
	var mappings []stun.Mapping
	// One observation at a time: the parser splits its input at line feeds.
	for _, o := range obs {
		if o.Kind == probe.KindSTUN {
			mappings = append(mappings, stun.MappingsFromRecords(o.Data)...)
		}
	}
	if len(mappings) == 0 {
		return stun.MappingAlgo, nil
	}
	return stun.MappingAlgo, stun.ClassifyMapping(mappings)
}
