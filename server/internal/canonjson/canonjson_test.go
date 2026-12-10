package canonjson

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"math"
	"math/rand/v2"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf16"
)

// vector is one entry of schemas/examples/canonical-json.vectors.json: an input value or a JSON
// text to parse, and the expected canonical text.
type vector struct {
	Name      string          `json:"name"`
	Input     json.RawMessage `json:"input"`
	JSON      *string         `json:"json"`
	Canonical string          `json:"canonical"`
	SHA256    string          `json:"sha256"`
}

func (v vector) check(t *testing.T) {
	t.Helper()
	text := []byte(v.Input)
	if v.JSON != nil {
		text = []byte(*v.JSON)
	}
	got, err := Canonicalize(text)
	if err != nil {
		t.Fatalf("%s: %v", v.Name, err)
	}
	if string(got) != v.Canonical {
		t.Errorf("%s:\n got %s\nwant %s", v.Name, got, v.Canonical)
	}
	if v.SHA256 != "" {
		sum := sha256.Sum256(got)
		if hex.EncodeToString(sum[:]) != v.SHA256 {
			t.Errorf("%s: sha256 %x, want %s", v.Name, sum, v.SHA256)
		}
	}
}

// TestSharedVectors runs the cross-language vectors once they are in the repository.
func TestSharedVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "schemas", "examples", "canonical-json.vectors.json"))
	if errors.Is(err, fs.ErrNotExist) {
		t.Skip("schemas/examples/canonical-json.vectors.json is not on this branch yet")
	}
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Vectors []vector `json:"vectors"`
	}
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Vectors) == 0 {
		t.Fatal("no vectors")
	}
	for _, v := range file.Vectors {
		v.check(t)
	}
}

func text(s string) *string { return &s }

// The local vectors mirror the shared ones (checked with JSON.stringify in Node.js 24) so that
// the package is tested before the shared file lands.
func TestLocalVectors(t *testing.T) {
	lineSep, eAcute, emoji := string(rune(0x2028)), string(rune(0xe9)), string(rune(0x1f600))
	vectors := []vector{
		{Name: "literals", JSON: text(`[null, true, false, "", [], {}]`), Canonical: `[null,true,false,"",[],{}]`},
		{Name: "integers", JSON: text(`[0, -0, 1, -1, 1.0, -0.0, 10, 9007199254740991, 9007199254740992, 9007199254740993]`),
			Canonical: `[0,0,1,-1,1,0,10,9007199254740991,9007199254740992,9007199254740992]`},
		{Name: "decimals", JSON: text(`[0.1, 0.5, 123.456, 124.04347527516074, -1.5, 0.30000000000000004]`),
			Canonical: `[0.1,0.5,123.456,124.04347527516074,-1.5,0.30000000000000004]`},
		{Name: "exponents", JSON: text(`[1e20, 1e21, 123456789012345680000, 1e-6, 1e-7, 1.5e-7, 0.000001234, 1.25e25]`),
			Canonical: `[100000000000000000000,1e+21,123456789012345680000,0.000001,1e-7,1.5e-7,0.000001234,1.25e+25]`},
		{Name: "extremes", JSON: text(`[5e-324, 2.2250738585072014e-308, 1.7976931348623157e308, -1.7976931348623157e308]`),
			Canonical: `[5e-324,2.2250738585072014e-308,1.7976931348623157e+308,-1.7976931348623157e+308]`},
		{Name: "spellings", JSON: text(`[1E2, 1e+2, 100.000, 0.1e1, 10e-1, -0.0e5]`), Canonical: `[100,100,100,1,1,0]`},
		{Name: "escapes", JSON: text(`"q\" b\\ \b\f\n\r\t \u0000\u0001\u001f / <&> ` + eAcute + lineSep + ` ` + emoji + `"`),
			Canonical: `"q\" b\\ \b\f\n\r\t \u0000\u0001\u001f / <&> ` + eAcute + lineSep + ` ` + emoji + `"`},
		{Name: "decoded escapes", JSON: text(`"\u0041\u00e9\u2028\ud83d\ude00\/\""`), Canonical: `"A` + eAcute + lineSep + emoji + `/\""`},
		{Name: "member order", JSON: text(`{"9":10,"10":9,"b":1,"a":2,"aa":3,"A":4,"":5,"` + eAcute + `":6,"` + string(rune(0xff61)) + `":7,"` + emoji + `":8}`),
			Canonical: `{"":5,"10":9,"9":10,"A":4,"a":2,"aa":3,"b":1,"` + eAcute + `":6,"` + emoji + `":8,"` + string(rune(0xff61)) + `":7}`},
		{Name: "nesting", JSON: text(`{"z":[{"b":[3,2,1],"a":{"d":null,"c":[true]}},"x"],"a":0.5}`),
			Canonical: `{"a":0.5,"z":[{"a":{"c":[true],"d":null},"b":[3,2,1]},"x"]}`},
	}
	for _, v := range vectors {
		v.check(t)
	}
}

func TestMarshalGoValues(t *testing.T) {
	type record struct {
		Z   string          `json:"z"`
		A   int             `json:"a"`
		Raw json.RawMessage `json:"raw"`
	}
	got, err := Marshal(record{Z: "<&>", A: 1, Raw: json.RawMessage(`{ "y": 1.50, "x": [ 2e0 ] }`)})
	if err != nil {
		t.Fatal(err)
	}
	if want := `{"a":1,"raw":{"x":[2],"y":1.5},"z":"<&>"}`; string(got) != want {
		t.Errorf("Marshal = %s, want %s", got, want)
	}
	line, _ := Line(map[string]any{"b": []string{"x"}, "a": int64(1) << 53})
	if string(line) != `{"a":9007199254740992,"b":["x"]}`+"\n" {
		t.Errorf("Line = %q", line)
	}
	// Integers above 2^53 are doubles too: the nearest one, as JavaScript writes it.
	for v, want := range map[any]string{
		int64(1)<<53 + 1:                     "9007199254740992",
		int64(-1)<<53 - 1:                    "-9007199254740992",
		json.Number("123456789012345678901"): "123456789012345680000",
		uint64(1) << 63:                      "9223372036854776000",
	} {
		if got, err := Marshal(v); err != nil || string(got) != want {
			t.Errorf("Marshal(%v) = %s, %v; want %s", v, got, err, want)
		}
	}
}

func TestRejects(t *testing.T) {
	for _, bad := range []string{`{"a":1} x`, `[1,`, `1e400`, ``} {
		if _, err := Canonicalize([]byte(bad)); err == nil {
			t.Errorf("Canonicalize(%q) succeeded", bad)
		}
	}
	// I-JSON: invalid UTF-8, UTF-8-encoded surrogates and unpaired surrogate escapes are errors,
	// in values and member names alike.
	for _, bad := range []string{
		"\"bad \xff byte\"", "{\"\xff\":1}", "\"\xed\xa0\x80\"",
		`"\ud800"`, `"\udc00"`, `"\ud800x"`, `"\ud800A"`, `{"\udfff":1}`, `["\ud83d"]`,
	} {
		if _, err := Canonicalize([]byte(bad)); err == nil {
			t.Errorf("Canonicalize(%q) succeeded", bad)
		}
	}
	for _, v := range []any{"bad \xff byte", map[string]any{"\xff": 1}, []any{"\xed\xa0\x80"}} {
		if _, err := Marshal(v); err == nil {
			t.Errorf("Marshal(%q) succeeded", v)
		}
	}
	for in, want := range map[string]string{
		`"\ud83d\ude00"`:         "\"\U0001F600\"",
		`"\\ud800"`:              `"\\ud800"`,
		`"a\\\"\ud83d\ude00"`:    "\"a\\\\\\\"\U0001F600\"",
		`["\\", "\ud83d\ude00"]`: "[\"\\\\\",\"\U0001F600\"]",
	} {
		if got, err := Canonicalize([]byte(in)); err != nil || string(got) != want {
			t.Errorf("Canonicalize(%s) = %s, %v; want %s", in, got, err, want)
		}
	}
	for _, f := range []float64{math.NaN(), math.Inf(1)} {
		if _, err := Marshal(f); err == nil {
			t.Errorf("Marshal(%v) succeeded", f)
		}
	}
	if got, err := Canonicalize([]byte(" [1] \n")); err != nil || string(got) != "[1]" {
		t.Errorf("surrounding whitespace: %s %v", got, err)
	}
}

func FuzzCanonicalize(f *testing.F) {
	f.Add([]byte(`{"b":[1,2.5,"x"],"a":{"c":null}}`))
	f.Add([]byte(`"\ud83d\ude00\u2028"`))
	f.Add([]byte(`["\ud800", "\\ud800", "\udc00\ud800", "\ud83d\ude00"]`))
	f.Fuzz(func(t *testing.T, in []byte) {
		out, err := Canonicalize(in)
		if err != nil {
			return
		}
		if err := Check(out); err != nil {
			t.Fatalf("canonical output %s fails Check: %v", out, err)
		}
		again, err := Canonicalize(out)
		if err != nil || string(again) != string(out) {
			t.Fatalf("canonical form is not a fixed point: %s -> %s (%v)", out, again, err)
		}
	})
}

// Arrays and objects nest at most MaxDepth levels; brackets inside strings do not count.
func TestDepthLimit(t *testing.T) {
	nest := func(n int) string {
		return strings.Repeat(`{"a":[`, n/2) + strings.Repeat("[", n%2) + `"x"` + strings.Repeat("]", n%2) + strings.Repeat(`]}`, n/2)
	}
	if err := Check([]byte(nest(MaxDepth))); err != nil {
		t.Errorf("%d levels: %v", MaxDepth, err)
	}
	if err := Check([]byte(nest(MaxDepth + 1))); err == nil {
		t.Errorf("%d levels passed", MaxDepth+1)
	}
	if err := CheckDepth([]byte(nest(56)), 56); err != nil {
		t.Errorf("56 levels against 56: %v", err)
	}
	if err := CheckDepth([]byte(nest(57)), 56); err == nil {
		t.Error("57 levels passed a limit of 56")
	}
	if _, err := Canonicalize([]byte(nest(MaxDepth + 1))); err == nil {
		t.Errorf("Canonicalize accepted %d levels", MaxDepth+1)
	}
	inString := `["` + strings.Repeat("[{", 100) + `\"]]"]`
	if err := Check([]byte(inString)); err != nil {
		t.Errorf("brackets inside a string count: %v", err)
	}
}

// Member names are in the order of their UTF-16 code units, which UTF-8 does not have where the
// surrogates of characters after U+FFFF meet those from U+E000.
func TestNameOrder(t *testing.T) {
	utf16Compare := func(a, b string) int {
		return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
	}
	parts := []string{"", "a", "b", "\x00", "\x7f", "é", "\u07ff", "\u0800", "\ud7ff", "\ue000", "\uf8ff", "\uffff", "\U00010000", "\U0001f600", "\U0010ffff", "한", "글"}
	gen := rand.New(rand.NewPCG(1, 9))
	word := func() string {
		var b strings.Builder
		for range gen.IntN(4) {
			b.WriteString(parts[gen.IntN(len(parts))])
		}
		return b.String()
	}
	for range 200_000 {
		a, b := word(), word()
		if got, want := compareUTF16(a, b), utf16Compare(a, b); got != want {
			t.Fatalf("%q and %q: %d, want %d", a, b, got, want)
		}
	}
	for _, a := range parts {
		for _, b := range parts {
			if got, want := compareUTF16(a, b), utf16Compare(a, b); got != want {
				t.Errorf("%q and %q: %d, want %d", a, b, got, want)
			}
		}
	}
	if n := testing.AllocsPerRun(10, func() { compareUTF16("a long name \U0001f600", "a long name \ue000") }); n != 0 {
		t.Errorf("a comparison allocates %v times", n)
	}
	// Invalid UTF-8 has no form, whatever its order.
	if _, err := Marshal(map[string]any{"\x80a": 1, "\xff": 2, "\xed\xa0\x80": 3}); err == nil {
		t.Error("invalid names are written")
	}
}

// Text is copied as it is.
func TestText(t *testing.T) {
	got, err := Marshal(map[string]any{"b": Text(`{"x":1}`), "a": []any{Text("2"), 3}})
	if err != nil || string(got) != `{"a":[2,3],"b":{"x":1}}` {
		t.Errorf("%s, %v", got, err)
	}
}
