package replay

import (
	"encoding/json"
	"math"
	"testing"
)

func TestFormatNumberMatchesECMAScript(t *testing.T) {
	cases := map[float64]string{
		0: "0", math.Copysign(0, -1): "0", 1: "1", -1.5: "-1.5", 0.1: "0.1",
		124.04347527516074: "124.04347527516074", 1e21: "1e+21", 1e20: "100000000000000000000",
		1e-6: "0.000001", 1e-7: "1e-7", 1.5e-7: "1.5e-7", 5e-324: "5e-324",
		1.7976931348623157e308: "1.7976931348623157e+308", 1 << 53: "9007199254740992",
		1 << 60: "1152921504606847000", 0.000123: "0.000123", 1.25e25: "1.25e+25",
	}
	for value, want := range cases {
		got, err := FormatNumber(value)
		if err != nil || got != want {
			t.Errorf("FormatNumber(%v) = %q, %v; want %q", value, got, err, want)
		}
	}
	for _, bad := range []float64{math.NaN(), math.Inf(1), math.Inf(-1)} {
		if _, err := FormatNumber(bad); err == nil {
			t.Errorf("FormatNumber(%v) succeeded", bad)
		}
	}
}

func TestCanonicalJSONSortsByUTF16AndEscapesLikeJSONStringify(t *testing.T) {
	value := map[string]any{
		"\uff61":     1.0,
		"\U0001f600": 2.0,
		"b":          "q\" b\\ n\n t\t z\x00 \u2028 <&>",
		"a":          map[string]any{"z": nil, "y": []any{true, false}},
	}
	got, err := CanonicalJSON(value)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"a":{"y":[true,false],"z":null},"b":"q\" b\\ n\n t\t z\u0000 ` + "\u2028" + ` <&>","` + "\U0001f600" + `":2,"` + "\uff61" + `":1}`
	if string(got) != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

func TestCanonicalJSONNormalisesGoValues(t *testing.T) {
	type record struct {
		B []int  `json:"b"`
		A string `json:"a"`
	}
	got, err := CanonicalJSON(map[string]any{"r": record{B: []int{3, 1}, A: "x"}, "n": json.Number("1.0"), "i": 7})
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"i":7,"n":1,"r":{"a":"x","b":[3,1]}}`; string(got) != want {
		t.Fatalf("got %s, want %s", got, want)
	}
}

func TestCanonicalJSONMatchesTheEnvDigestExample(t *testing.T) {
	// schemas/examples/plan-request.example.json: envDigest is the SHA-256 of the canonical env.
	env := map[string]any{
		"userAgent": "Mozilla/5.0", "platform": "Linux x86_64", "languages": []any{"en-US", "en"},
		"timeZone": "UTC", "screen": []any{1280.0, 800.0, 24.0}, "devicePixelRatio": 2.0,
		"hardwareConcurrency": 8.0,
	}
	got, err := CanonicalJSON(env)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"devicePixelRatio":2,"hardwareConcurrency":8,"languages":["en-US","en"],"platform":"Linux x86_64","screen":[1280,800,24],"timeZone":"UTC","userAgent":"Mozilla/5.0"}`
	if string(got) != want {
		t.Fatalf("got %s", got)
	}
}
