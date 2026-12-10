package ingest

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"reflect"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/ingest/ipintel"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// fakeIntel answers lookups by resolver network.
type fakeIntel map[string]ipintel.Result

var fakeSources = []ipintel.SourceInfo{{Field: "asn", Name: "asn.tsv", Format: "ip2asn-tsv", SHA256: "aa", Bytes: 1, UpdatedAt: "2026-12-01T00:00:00.000Z"}}

func (f fakeIntel) Lookup(addr netip.Addr) (ipintel.Result, error) {
	r := ipintel.Basic(addr)
	if v, ok := f[queryNetwork(addr).String()]; ok {
		r.ASN, r.ASOrg, r.Country = v.ASN, v.ASOrg, v.Country
	}
	r.Sources = fakeSources
	return r, nil
}

func intelOf(asn uint32, org, country string) ipintel.Result {
	return ipintel.Result{ASN: &asn, ASOrg: &org, Country: &country}
}

func dnsQuery(seq int, resolver string, ecs string) map[string]any {
	q := map[string]any{"type": "query", "instance": "lab-1", "seq": seq, "resolver": resolver, "qname": "n-1-t.r.probe.example"}
	if ecs != "" {
		q["edns"] = map[string]any{"options": []any{map[string]any{"code": 8, "ecs": map[string]any{"address": ecs, "sourcePrefix": 24}}}}
	}
	return q
}

// The N8 raw lists every resolver network of the recorded queries once, in order of first
// appearance, with what one snapshot of the IP intelligence sources says about it (registry
// net.dns.resolver, resolverNetworks and sources). Fetches do not count.
func TestResolverNetworks(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.IPIntel = fakeIntel{
			"192.0.2.0/24":    intelOf(64500, "Example DNS", "kr"),
			"198.51.100.0/24": intelOf(64500, "Example DNS", "JP"),
		}
	})
	dns := []any{
		dnsQuery(1, "192.0.2.53:41000", "198.51.100.0"),
		map[string]any{"type": "fetch", "instance": "lab-1", "seq": 2, "client": "203.0.113.9:51000"},
		dnsQuery(3, "192.0.2.54:41001", ""),
		dnsQuery(4, "198.51.100.7:53", ""),
		dnsQuery(5, "[2001:db8:1::53]:53", ""),
		dnsQuery(6, "[::ffff:203.0.113.77]:53", ""),
		dnsQuery(7, "2001:db8:1:ffff::1", ""),
	}
	networks, sources := h.svc.resolverNetworks(dns)
	want := []any{
		map[string]any{"network": "192.0.2.0/24", "address": "192.0.2.53", "asn": uint32(64500), "asOrg": "Example DNS", "country": "KR"},
		map[string]any{"network": "198.51.100.0/24", "address": "198.51.100.7", "asn": uint32(64500), "asOrg": "Example DNS", "country": "JP"},
		map[string]any{"network": "2001:db8:1::/48", "address": "2001:db8:1::53", "asn": nil, "asOrg": nil, "country": nil},
		map[string]any{"network": "203.0.113.0/24", "address": "203.0.113.77", "asn": nil, "asOrg": nil, "country": nil},
	}
	if !reflect.DeepEqual(networks, want) {
		t.Errorf("resolverNetworks = %v", networks)
	}
	if list, _ := sources.([]any); len(list) != 1 || list[0].(map[string]any)["name"] != "asn.tsv" {
		t.Errorf("sources = %v", sources)
	}
	// Without IP intelligence the entries have no ASN, organisation or country, and no sources.
	plain := newHarness(t, nil)
	networks, sources = plain.svc.resolverNetworks(dns)
	if len(networks) != 4 || networks[0].(map[string]any)["asn"] != nil {
		t.Errorf("without IP intelligence: %v", networks)
	}
	if list, _ := sources.([]any); list == nil || len(list) != 0 {
		t.Errorf("sources without IP intelligence = %#v", sources)
	}
}

// The report's dns value comes from the first query and is missing when the queries came from
// several operators: networks of one ASN are one operator, a network of unknown ASN counts on its
// own. The country shows only when every query network has the same one.
func TestReportDNSValue(t *testing.T) {
	h := newHarness(t, func(c *Config) {
		c.IPIntel = fakeIntel{
			"192.0.2.0/24":    intelOf(64500, "Example DNS", "KR"),
			"198.51.100.0/24": intelOf(64500, "Example DNS", "JP"),
			"203.0.113.0/24":  intelOf(15169, "GOOGLE", "US"),
		}
	})
	withDrops := func(dropped map[string]int64, queries ...any) map[string]any {
		t.Helper()
		networks, sources := h.svc.resolverNetworks(queries)
		data, _ := json.Marshal(map[string]any{"observations": queries, "resolverNetworks": networks, "sources": sources})
		var raw map[string]any
		if err := json.Unmarshal(data, &raw); err != nil {
			t.Fatal(err)
		}
		return h.svc.dnsValue(&evidenceView{records: map[string]object{"net.dns.resolver": raw}, dropped: dropped})
	}
	value := func(queries ...any) map[string]any {
		t.Helper()
		return withDrops(nil, queries...)
	}
	check := func(name string, got map[string]any, status string, want map[string]any) {
		t.Helper()
		if got["status"] != status {
			t.Errorf("%s: %v", name, got)
			return
		}
		v, _ := got["value"].(object)
		for k, w := range want {
			if v[k] != w {
				t.Errorf("%s: %s = %v, want %v", name, k, v[k], w)
			}
		}
	}
	// One operator over two networks that disagree on the country; ECS from the first query only.
	check("one operator", value(
		dnsQuery(2, "198.51.100.7:53", "10.0.0.0"), dnsQuery(1, "192.0.2.53:41000", "198.51.100.0"), dnsQuery(3, "192.0.2.54:41000", "10.1.0.0"),
	), "ok", map[string]any{"resolver": "192.0.2.53", "asOrg": "Example DNS", "country": nil, "operator": nil, "ecsSubnet": "198.51.100.0/24"})
	check("a public resolver", value(dnsQuery(1, "203.0.113.8:53", "")), "ok",
		map[string]any{"resolver": "203.0.113.8", "asOrg": "GOOGLE", "country": "US", "operator": "Google Public DNS", "ecsSubnet": nil})
	several := value(dnsQuery(1, "192.0.2.53:41000", ""), dnsQuery(2, "203.0.113.8:53", ""))
	if several["status"] != "missing" || several["reason"] != "unavailable" || several["detail"] != SeveralResolvers {
		t.Errorf("two operators: %v", several)
	}
	unknown := value(dnsQuery(1, "192.0.2.53:41000", ""), dnsQuery(2, "[2001:db8::1]:53", ""))
	if unknown["detail"] != SeveralResolvers {
		t.Errorf("a network of unknown ASN: %v", unknown)
	}
	if v := value(dnsQuery(2, "192.0.2.53:41000", "")); v["status"] != "missing" || v["detail"] == SeveralResolvers {
		t.Errorf("no first query: %v", v)
	}
	if v := value(map[string]any{"type": "fetch", "seq": 1, "client": "192.0.2.10:1"}); v["status"] != "missing" {
		t.Errorf("only a fetch: %v", v)
	}
	// A query that was not recorded could be the visitor's, so the value is missing: dnsauth says
	// so with a "refused" observation, and the bundle's dropped counts with DNS drops.
	refused := map[string]any{"type": "refused", "instance": "lab-1", "seq": 2}
	if v := value(dnsQuery(1, "192.0.2.53:41000", "198.51.100.0"), refused); v["status"] != "missing" || v["reason"] != "unavailable" || v["detail"] != IncompleteDNS {
		t.Errorf("a refused query: %v", v)
	}
	if v := withDrops(map[string]int64{"dns": 2}, dnsQuery(1, "192.0.2.53:41000", "")); v["status"] != "missing" || v["detail"] != IncompleteDNS {
		t.Errorf("dropped DNS observations: %v", v)
	}
	if v := withDrops(map[string]int64{"dns": 1}); v["detail"] != IncompleteDNS {
		t.Errorf("only dropped DNS observations: %v", v)
	}
	if v := withDrops(map[string]int64{"css-probes": 3}, dnsQuery(1, "192.0.2.53:41000", "198.51.100.0")); v["status"] != "ok" {
		t.Errorf("drops of another kind: %v", v)
	}
}

// A DNS observation dropped after the session's bundle was sealed still reaches the report: the
// first drop of a kind files the session for a reseal, and the resealed bundle's dropped counts
// make the dns value missing (server-probes-r6-2).
func TestDroppedDNSReachesTheReport(t *testing.T) {
	h := demoHarness(t)
	ctx := context.Background()
	sid := h.visitBrowser(1)
	if v := at(h.report(sid), "network", "dns", "status"); v != "ok" {
		t.Fatalf("before the drop: dns %v", v)
	}
	tooLarge := store.Observation{Kind: store.ObservationDNS, Signal: "net.dns.resolver",
		Data: json.RawMessage(`{"type":"query","resolver":"192.0.2.53","pad":"` + strings.Repeat("p", store.MaxObservationBytes) + `"}`)}
	if err := h.st.ObserveSession(ctx, sid, tooLarge); !errors.Is(err, store.ErrSessionFull) {
		t.Fatalf("an oversized observation: %v", err)
	}
	h.sealPending()
	dns := at(h.report(sid), "network", "dns")
	if m, _ := dns.(map[string]any); m["status"] != "missing" || m["detail"] != IncompleteDNS {
		t.Errorf("after the drop: dns %v", dns)
	}
}
