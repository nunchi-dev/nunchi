package netfp

import (
	"testing"
	"unicode/utf8"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
)

// Every adapter value is text that canonical JSON accepts, whatever bytes a client put into its
// HPACK names: one byte of a multi-byte character once made the Akamai value invalid UTF-8, and
// the session could no longer be sealed (review finding cross-derivation-path-2).
func TestAkamaiValueIsText(t *testing.T) {
	in := &Inputs{HTTP2: &h2cap.Preface{Headers: &h2cap.HeaderBlock{PseudoHeaderOrder: []string{":m", ":\xc3\xa9", ":\xff", ": "}}}}
	r := computeAkamai(in)
	if r.Value == nil || !utf8.ValidString(*r.Value) || *r.Value != "|00|0|m,?,?,?" {
		t.Fatalf("akamai = %v", r.Value)
	}
}

func FuzzAdapterValuesAreText(f *testing.F) {
	f.Add(":method", ":\xc3\xa9", uint16(1), uint32(65536))
	f.Add(":\xff", ":", uint16(0), uint32(0))
	f.Fuzz(func(t *testing.T, a, b string, id uint16, value uint32) {
		p := &h2cap.Preface{
			Settings: []h2cap.SettingsFrame{{Settings: []h2cap.Setting{{ID: id, Value: value}}}},
			Headers:  &h2cap.HeaderBlock{PseudoHeaderOrder: []string{a, b}},
		}
		for id, r := range ComputeAll(&Inputs{HTTP2: p}) {
			if _, err := canonjson.Marshal(map[string]any{"value": r.Value, "components": r.Components}); err != nil {
				t.Fatalf("%s: %v", id, err)
			}
		}
	})
}
