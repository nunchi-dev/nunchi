package replay

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// CanonicalJSON serialises a JSON value in canonical form (RFC 8785; docs/specs/evidence-bundle.md,
// "Canonical JSON"): object members sorted by the UTF-16 code units of their names, no
// insignificant whitespace, numbers as ECMAScript Number#toString writes them and strings escaped
// as JSON.stringify escapes them. It writes the members itself, in sorted order: JSON.stringify of
// an object is not this form in general, because it writes array-index names ("9", "10") first and
// in numeric order. repro/python's canonical_json and every other implementation are tested
// against the same shared vectors (schemas/examples/canonical-json.vectors.json), so equal values
// give equal bytes across languages.
//
// Supported values: nil, bool, string, float64, int, int64, json.Number, map[string]any and
// []any (what json.Unmarshal into any produces, with or without UseNumber).
func CanonicalJSON(value any) ([]byte, error) {
	var buf bytes.Buffer
	if err := writeCanonical(&buf, value); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func writeCanonical(buf *bytes.Buffer, value any) error {
	switch v := value.(type) {
	case nil:
		buf.WriteString("null")
	case bool:
		buf.WriteString(strconv.FormatBool(v))
	case string:
		return writeString(buf, v)
	case float64:
		text, err := FormatNumber(v)
		if err != nil {
			return err
		}
		buf.WriteString(text)
	case int:
		return writeCanonical(buf, int64(v))
	case int64:
		// JSON numbers are IEEE-754 doubles (RFC 8785): a large integer means the nearest double.
		text, err := FormatNumber(float64(v))
		if err != nil {
			return err
		}
		buf.WriteString(text)
	case json.Number:
		f, err := v.Float64()
		if err != nil {
			return fmt.Errorf("number %q: %w", v, err)
		}
		return writeCanonical(buf, f)
	case map[string]any:
		keys := make([]string, 0, len(v))
		for key := range v {
			keys = append(keys, key)
		}
		sort.Slice(keys, func(i, j int) bool { return lessUTF16(keys[i], keys[j]) })
		buf.WriteByte('{')
		for i, key := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeString(buf, key); err != nil {
				return err
			}
			buf.WriteByte(':')
			if err := writeCanonical(buf, v[key]); err != nil {
				return err
			}
		}
		buf.WriteByte('}')
	case []any:
		buf.WriteByte('[')
		for i, item := range v {
			if i > 0 {
				buf.WriteByte(',')
			}
			if err := writeCanonical(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte(']')
	case []string:
		items := make([]any, len(v))
		for i, item := range v {
			items[i] = item
		}
		return writeCanonical(buf, items)
	default:
		// Structs, typed slices and maps: normalise through encoding/json first.
		raw, err := json.Marshal(value)
		if err != nil {
			return fmt.Errorf("%T has no canonical JSON form: %w", value, err)
		}
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		var generic any
		if err := decoder.Decode(&generic); err != nil {
			return err
		}
		return writeCanonical(buf, generic)
	}
	return nil
}

func lessUTF16(a, b string) bool {
	ua, ub := utf16.Encode([]rune(a)), utf16.Encode([]rune(b))
	for i := 0; i < len(ua) && i < len(ub); i++ {
		if ua[i] != ub[i] {
			return ua[i] < ub[i]
		}
	}
	return len(ua) < len(ub)
}

// writeString writes s as JSON.stringify does. Invalid UTF-8 has no JSON form: RFC 8785 builds on
// I-JSON, which requires valid Unicode, and rewriting the bytes (as U+FFFD or as escapes) would
// silently change digests, so it is an error.
func writeString(buf *bytes.Buffer, s string) error {
	if !utf8.ValidString(s) {
		return fmt.Errorf("string %q is not valid UTF-8", s)
	}
	buf.WriteByte('"')
	for len(s) > 0 {
		r, size := utf8.DecodeRuneInString(s)
		switch r {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		default:
			if r < 0x20 {
				fmt.Fprintf(buf, `\u%04x`, r)
			} else {
				buf.WriteString(s[:size])
			}
		}
		s = s[size:]
	}
	buf.WriteByte('"')
	return nil
}

// FormatNumber formats a float64 as ECMAScript Number#toString does.
func FormatNumber(f float64) (string, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "", fmt.Errorf("%v has no JSON representation", f)
	}
	if f == 0 {
		return "0", nil
	}
	sign := ""
	if f < 0 {
		sign, f = "-", -f
	}
	// Shortest round-trip digits and exponent: "d.ddde±x".
	exp := strconv.FormatFloat(f, 'e', -1, 64)
	mantissa, expText, _ := strings.Cut(exp, "e")
	exponent, err := strconv.Atoi(expText)
	if err != nil {
		return "", err
	}
	digits := strings.Replace(mantissa, ".", "", 1)
	digits = strings.TrimRight(digits, "0")
	if digits == "" {
		digits = "0"
	}
	k := len(digits)
	n := exponent + 1 // value = 0.d1...dk * 10^n
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k), nil
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:], nil
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits, nil
	}
	e := n - 1
	mant := digits
	if k > 1 {
		mant = digits[:1] + "." + digits[1:]
	}
	signE := "+"
	if e < 0 {
		signE, e = "-", -e
	}
	return sign + mant + "e" + signE + strconv.Itoa(e), nil
}
