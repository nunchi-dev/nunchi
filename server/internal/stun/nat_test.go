package stun

import (
	"net/netip"
	"testing"
)

func m(server, client string) Mapping {
	return Mapping{Transport: "udp", Server: netip.MustParseAddrPort(server), Client: netip.MustParseAddrPort(client)}
}

func TestClassifyMapping(t *testing.T) {
	cases := []struct {
		name string
		in   []Mapping
		want string
	}{
		{"single address", []Mapping{m("10.77.0.10:3478", "203.0.113.5:40000")}, MappingUnknown},
		{"independent", []Mapping{
			m("10.77.0.10:3478", "203.0.113.5:40000"),
			m("10.77.0.11:3478", "203.0.113.5:40000"),
		}, MappingEndpointIndependent},
		{"independent, two sockets", []Mapping{
			m("10.77.0.10:3478", "203.0.113.5:40000"),
			m("10.77.0.10:3478", "203.0.113.5:40002"),
			m("10.77.0.11:3478", "203.0.113.5:40002"),
		}, MappingEndpointIndependent},
		{"address dependent", []Mapping{
			m("10.77.0.10:3478", "203.0.113.5:40000"),
			m("10.77.0.10:3479", "203.0.113.5:40000"),
			m("10.77.0.11:3478", "203.0.113.5:41234"),
		}, MappingAddressDependent},
		{"address and port dependent", []Mapping{
			m("10.77.0.10:3478", "203.0.113.5:40000"),
			m("10.77.0.10:3479", "203.0.113.5:52011"),
			m("10.77.0.11:3478", "203.0.113.5:61002"),
		}, MappingAddressAndPortDependent},
		{"endpoint dependent, port untested", []Mapping{
			m("10.77.0.10:3478", "203.0.113.5:40000"),
			m("10.77.0.11:3478", "203.0.113.5:41234"),
		}, MappingEndpointDependent},
		{"one ip, ports differ", []Mapping{
			m("10.77.0.10:3478", "203.0.113.5:40000"),
			m("10.77.0.10:3479", "203.0.113.5:40001"),
		}, MappingAddressAndPortDependent},
		{"one ip, ports agree", []Mapping{
			m("10.77.0.10:3478", "203.0.113.5:40000"),
			m("10.77.0.10:3479", "203.0.113.5:40000"),
		}, MappingUnknown},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ClassifyMapping(tc.in)
			if len(got) != 1 {
				t.Fatalf("got %d verdicts", len(got))
			}
			if got[0].Behavior != tc.want || got[0].Algo != MappingAlgo || got[0].Family != "ipv4" {
				t.Fatalf("verdict = %+v, want %s", got[0], tc.want)
			}
		})
	}
}

func TestClassifyMappingSeparatesFamilies(t *testing.T) {
	got := ClassifyMapping([]Mapping{
		m("10.77.0.10:3478", "203.0.113.5:40000"),
		m("10.77.0.11:3478", "203.0.113.5:40000"),
		m("[2001:db8::10]:3478", "[2001:db8:1::5]:40000"),
	})
	if len(got) != 2 || got[0].Family != "ipv4" || got[1].Family != "ipv6" {
		t.Fatalf("verdicts = %+v", got)
	}
	if got[0].Behavior != MappingEndpointIndependent || got[1].Behavior != MappingUnknown {
		t.Fatalf("verdicts = %+v", got)
	}
}

func TestMappingsFromRecords(t *testing.T) {
	jsonl := []byte(`{"kind":"stun","signal":"media.ice","at":"2026-12-02T10:00:00Z","nonce":"n_1","data":{"type":"message","transport":"udp","server":"10.77.0.10:3478","client":"203.0.113.5:40000"}}
{"type":"turn-auth","transport":"udp","server":"10.77.0.11:3478","client":"203.0.113.5:40000","verdict":true}
{"type":"turn-auth","transport":"udp","server":"10.77.0.12:3478","client":"203.0.113.5:1","verdict":false}
not json

{"type":"message","transport":"udp","server":"bad","client":"203.0.113.5:40000"}
`)
	got := MappingsFromRecords(jsonl)
	if len(got) != 2 {
		t.Fatalf("mappings = %+v", got)
	}
	if v := ClassifyMapping(got); v[0].Behavior != MappingEndpointIndependent {
		t.Fatalf("verdict = %+v", v)
	}
}
