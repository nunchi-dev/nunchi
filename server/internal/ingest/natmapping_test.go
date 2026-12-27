package ingest

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/cssprobe"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/stun"
)

// stunRequest is a STUN binding request as the probe records it: the client's mapped address at
// a probe address.
func stunRequest(server, client string) store.Observation {
	data := fmt.Sprintf(`{"type":%q,"instance":"test","transport":"udp","server":%q,"client":%q,"method":"binding","class":"request"}`, stun.TypeMessage, server, client)
	return store.Observation{Kind: probe.KindSTUN, Signal: probe.SignalICE, Data: json.RawMessage(data)}
}

// turnAuth is a TURN long-term-credential check of the probe.
func turnAuth(server, client string, verdict bool) store.Observation {
	data := fmt.Sprintf(`{"type":%q,"instance":"test","transport":"udp","server":%q,"client":%q,"method":"allocate","verdict":%t}`, stun.TypeTURNAuth, server, client, verdict)
	return store.Observation{Kind: probe.KindSTUN, Signal: probe.SignalICE, Data: json.RawMessage(data)}
}

// The bundle classifies the session's STUN and TURN requests into natMapping in
// derived/network.json (docs/proposals/W4-contract.md).
func TestBundleClassifiesNATMapping(t *testing.T) {
	const (
		probeA, probeA2, probeB = "203.0.113.1:3478", "203.0.113.1:3479", "203.0.113.2:3478"
		mapped, mapped2         = "192.0.2.10:40000", "192.0.2.10:40001"
	)
	// visit records each observation on the page that pageOf names (a second page nonce for 1),
	// a second apart.
	visit := func(t *testing.T, stunProbe bool, conn bool, pageOf []int, obs ...store.Observation) map[string]any {
		ctx := context.Background()
		h := newHarness(t, func(c *Config) {
			if stunProbe {
				c.Probes.ICEServers = testICEServers
			}
		})
		if conn {
			h.openConn(0x0a0a)
		}
		sess := h.session()
		second, err := h.st.IssueNonce(ctx, sess.SID)
		if err != nil {
			t.Fatal(err)
		}
		nonces := []string{sess.Nonce, second}
		for i, o := range obs {
			page := 0
			if pageOf != nil {
				page = pageOf[i]
			}
			h.now = h.now.Add(time.Second)
			if err := h.st.ObserveNonce(ctx, nonces[page], o); err != nil {
				t.Fatal(err)
			}
		}
		return h.networkDoc(sess.SID)
	}
	verdicts := func(t *testing.T, doc map[string]any) []any {
		t.Helper()
		if at(doc, "algorithms", natMappingKey) != stun.MappingAlgo {
			t.Fatalf("algorithms %v", doc["algorithms"])
		}
		v, _ := at(doc, "values", natMappingKey).([]any)
		if len(v) == 0 {
			t.Fatalf("values %v", doc["values"])
		}
		return v
	}

	t.Run("endpoint-independent", func(t *testing.T) {
		doc := visit(t, true, true, nil, stunRequest(probeA, mapped), stunRequest(probeB, mapped))
		v := verdicts(t, doc)
		want := map[string]any{"algo": stun.MappingAlgo, "transport": "udp", "family": "ipv4", "behavior": stun.MappingEndpointIndependent,
			"serverIps": float64(2), "servers": float64(2), "mappedAddresses": float64(1)}
		if len(v) != 1 || fmt.Sprint(v[0]) != fmt.Sprint(want) {
			t.Errorf("natMapping %v", v)
		}
		if at(doc, "algorithms", "ja4") != "ja4-v1" || at(doc, "values", "ja4") == nil {
			t.Errorf("the connection's values are gone: %v", doc["values"])
		}
	})
	t.Run("address-and-port-dependent", func(t *testing.T) {
		v := verdicts(t, visit(t, true, true, nil, stunRequest(probeA, mapped), stunRequest(probeA2, mapped2)))
		if at(v[0].(map[string]any), "behavior") != stun.MappingAddressAndPortDependent {
			t.Errorf("natMapping %v", v)
		}
	})
	// The requests of two pages of the session count together.
	t.Run("two pages", func(t *testing.T) {
		v := verdicts(t, visit(t, true, true, []int{0, 1}, stunRequest(probeA, mapped), stunRequest(probeB, mapped)))
		if at(v[0].(map[string]any), "behavior") != stun.MappingEndpointIndependent {
			t.Errorf("natMapping %v", v)
		}
	})
	t.Run("successful TURN authentication", func(t *testing.T) {
		v := verdicts(t, visit(t, true, true, nil, turnAuth(probeA, mapped, true)))
		if at(v[0].(map[string]any), "behavior") != stun.MappingUnknown {
			t.Errorf("natMapping %v", v)
		}
	})
	t.Run("failed TURN authentication only", func(t *testing.T) {
		doc := visit(t, true, true, nil, turnAuth(probeA, mapped, false))
		if at(doc, "algorithms", natMappingKey) != stun.MappingAlgo || at(doc, "values", natMappingKey) != nil {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	t.Run("no request", func(t *testing.T) {
		doc := visit(t, true, true, nil)
		if at(doc, "algorithms", natMappingKey) != stun.MappingAlgo || at(doc, "values", natMappingKey) != nil {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	t.Run("no STUN probe", func(t *testing.T) {
		doc := visit(t, false, true, nil, stunRequest(probeA, mapped), stunRequest(probeB, mapped))
		if at(doc, "algorithms", natMappingKey) != nil || at(doc, "values", natMappingKey) != nil {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	// A session with no connection lists natMapping alone, no network fingerprint.
	t.Run("no connection", func(t *testing.T) {
		doc := visit(t, true, false, nil, stunRequest(probeA, mapped), stunRequest(probeB, mapped))
		algorithms, _ := doc["algorithms"].(map[string]any)
		if len(algorithms) != 1 || len(verdicts(t, doc)) != 1 {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	t.Run("beside cssBits", func(t *testing.T) {
		catalog := cssCatalog(t)
		ctx := context.Background()
		h := newHarness(t, func(c *Config) {
			c.Probes.ICEServers = testICEServers
			c.Probes.CSSCatalogs = []*cssprobe.Catalog{catalog}
		})
		sess := h.session()
		for _, o := range []store.Observation{stunRequest(probeA, mapped), cssLoad("nunchi-css", 1, 0), stunRequest(probeB, mapped)} {
			h.now = h.now.Add(time.Second)
			if err := h.st.ObserveNonce(ctx, sess.Nonce, o); err != nil {
				t.Fatal(err)
			}
		}
		doc := h.networkDoc(sess.SID)
		algorithms, _ := doc["algorithms"].(map[string]any)
		if len(algorithms) != 2 || at(doc, "values", cssBitsKey) == nil || len(verdicts(t, doc)) != 1 {
			t.Errorf("algorithms %v, values %v", doc["algorithms"], doc["values"])
		}
	})
	// The stored value is what the W4 formula gives on the bundle's own network/stun.jsonl, so a
	// reader can recompute it from the bundle (docs/proposals/W4-contract.md).
	t.Run("recomputed from the bundle", func(t *testing.T) {
		const (
			probe6A, probe6B = "[2001:db8::1]:3478", "[2001:db8::2]:3478"
			mapped6          = "[2001:db8:1::10]:40000"
			mapped3          = "192.0.2.10:40002"
		)
		ctx := context.Background()
		h := newHarness(t, func(c *Config) { c.Probes.ICEServers = testICEServers })
		h.openConn(0x0a0a)
		sess := h.session()
		second, err := h.st.IssueNonce(ctx, sess.SID)
		if err != nil {
			t.Fatal(err)
		}
		pages := []struct {
			nonce string
			obs   store.Observation
		}{
			{sess.Nonce, stunRequest(probeA, mapped)},
			{second, stunRequest(probe6A, mapped6)},
			{sess.Nonce, turnAuth(probeB, mapped2, false)},
			{second, stunRequest(probeA2, mapped2)},
			{sess.Nonce, stunRequest(probe6B, mapped6)},
			{second, turnAuth(probeB, mapped3, true)},
		}
		for _, p := range pages {
			h.now = h.now.Add(time.Second)
			if err := h.st.ObserveNonce(ctx, p.nonce, p.obs); err != nil {
				t.Fatal(err)
			}
		}
		doc := h.networkDoc(sess.SID)
		var raw []byte
		for _, f := range h.manifest(sess.SID).Files {
			if f.Path == "network/"+probe.KindSTUN+".jsonl" {
				if raw, err = h.st.Blobs().Get(ctx, f.SHA256); err != nil {
					t.Fatal(err)
				}
			}
		}
		if raw == nil {
			t.Fatal("the bundle has no network/stun.jsonl")
		}
		recomputed, err := json.Marshal(stun.ClassifyMapping(stun.MappingsFromRecords(raw)))
		if err != nil {
			t.Fatal(err)
		}
		var want []any
		if err := json.Unmarshal(recomputed, &want); err != nil {
			t.Fatal(err)
		}
		got := verdicts(t, doc)
		if !reflect.DeepEqual(got, want) {
			t.Errorf("natMapping %v, recomputed %v", got, want)
		}
		// Both families, with the behaviours that the requests give.
		behaviours := map[any]any{}
		for _, v := range got {
			behaviours[at(v.(map[string]any), "family")] = at(v.(map[string]any), "behavior")
		}
		if len(got) != 2 || behaviours["ipv4"] != stun.MappingAddressAndPortDependent || behaviours["ipv6"] != stun.MappingEndpointIndependent {
			t.Errorf("natMapping %v", got)
		}
	})
	// The report still reads the connection's values beside the natMapping list.
	t.Run("report", func(t *testing.T) {
		h := newHarness(t, func(c *Config) { c.Probes.ICEServers = testICEServers })
		h.openConn(0x0a0a)
		sess := h.session()
		for _, o := range []store.Observation{stunRequest(probeA, mapped), stunRequest(probeB, mapped)} {
			if err := h.st.ObserveNonce(context.Background(), sess.Nonce, o); err != nil {
				t.Fatal(err)
			}
		}
		verdicts(t, h.networkDoc(sess.SID))
		ev, err := h.svc.evidence(context.Background(), h.manifest(sess.SID))
		if err != nil {
			t.Fatal(err)
		}
		if ev.derived["ja4"] == "" || ev.derived[natMappingKey] != "" {
			t.Errorf("the report reads %v", ev.derived)
		}
	})
}
