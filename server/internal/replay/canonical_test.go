package replay

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"math"
	"os"
	"path/filepath"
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

func TestArrayIndexNamesSortAsStrings(t *testing.T) {
	// JSON.stringify writes such names first and in numeric order (0, 9, 10, 3379, 7936, 34076)
	// whatever order they were inserted in; the canonical order compares them as strings.
	value := map[string]any{"9": 4, "10": 3, "7936": "VENDOR", "34076": 1, "3379": 2, "0": 5, "01": 6}
	got, err := CanonicalJSON(value)
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"0":5,"01":6,"10":3,"3379":2,"34076":1,"7936":"VENDOR","9":4}`; string(got) != want {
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

func TestLargeIntegersRoundToTheNearestDouble(t *testing.T) {
	for value, want := range map[int64]string{
		1<<53 + 1:           "9007199254740992", // ties to even
		-1 << 62:            "-4611686018427388000",
		1234567890123456789: "1234567890123456800",
		-9007199254740993:   "-9007199254740992",
	} {
		got, err := CanonicalJSON(value)
		if err != nil || string(got) != want {
			t.Errorf("CanonicalJSON(%d) = %s, %v; want %s", value, got, err, want)
		}
	}
	got, err := CanonicalJSON(json.Number("123456789012345680000"))
	if err != nil || string(got) != "123456789012345680000" {
		t.Errorf("json.Number: %s, %v", got, err)
	}
}

// The contract's shared vectors (schemas/examples/canonical-json.vectors.json): the same file is
// checked by scripts/validate-registry.mjs and the Python implementations.
func TestSharedContractVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "schemas", "examples", "canonical-json.vectors.json"))
	if errors.Is(err, fs.ErrNotExist) {
		t.Skip("shared vectors come with the contract change")
	}
	if err != nil {
		t.Fatal(err)
	}
	var document struct {
		Vectors []struct {
			Name      string          `json:"name"`
			Input     json.RawMessage `json:"input"`
			JSON      *string         `json:"json"`
			Canonical string          `json:"canonical"`
			SHA256    string          `json:"sha256"`
		} `json:"vectors"`
	}
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatal(err)
	}
	if len(document.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	for _, vector := range document.Vectors {
		source := []byte(vector.Input)
		if vector.JSON != nil {
			source = []byte(*vector.JSON)
		}
		decoder := json.NewDecoder(bytes.NewReader(source))
		decoder.UseNumber()
		var value any
		if err := decoder.Decode(&value); err != nil {
			t.Fatalf("%s: %v", vector.Name, err)
		}
		got, err := CanonicalJSON(value)
		if err != nil || string(got) != vector.Canonical {
			t.Errorf("%s: got %s, %v; want %s", vector.Name, got, err, vector.Canonical)
			continue
		}
		if vector.SHA256 != "" {
			if sum := sha256.Sum256(got); hex.EncodeToString(sum[:]) != vector.SHA256 {
				t.Errorf("%s: sha256 differs", vector.Name)
			}
		}
	}
}

func TestInvalidUTF8IsAnError(t *testing.T) {
	for name, value := range map[string]any{
		"string":      "a\xffb",
		"member name": map[string]any{"k\xc3": 1.0},
		"surrogate":   "\xed\xa0\x80", // U+D800 encoded as UTF-8 is invalid too
	} {
		if got, err := CanonicalJSON(value); err == nil {
			t.Errorf("%s: got %q, want an error", name, got)
		}
	}
}
