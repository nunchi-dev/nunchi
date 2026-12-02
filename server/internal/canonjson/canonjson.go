// Package canonjson writes canonical JSON, the one serialisation of every JSON document and JSON
// Lines record in an evidence bundle (docs/specs/evidence-bundle.md, "Canonical JSON"): RFC 8785
// with object members sorted by UTF-16 code units, no insignificant whitespace, numbers as
// ECMAScript Number#toString writes them and strings escaped as JSON.stringify escapes them. It is
// also the form of envDigest (docs/specs/dedup.md) and of the SDK's stableStringify, so equal values
// give equal bytes in TypeScript, Go and Python.
//
// encoding/json is not canonical: it escapes <, >, & and U+2028/U+2029 and keeps struct field
// order. Use Marshal and Canonicalize for anything that goes into a bundle.
package canonjson

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// Marshal returns the canonical JSON of v. It accepts what json.Unmarshal into any produces (with
// or without UseNumber) and int, int64, []string and json.RawMessage; any other value, structs
// included, is normalised through encoding/json first.
func Marshal(v any) ([]byte, error) {
	var b bytes.Buffer
	if err := write(&b, v); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// Canonicalize parses one JSON value and returns its canonical form.
func Canonicalize(text []byte) ([]byte, error) {
	v, err := decode(text)
	if err != nil {
		return nil, err
	}
	return Marshal(v)
}

// Line returns Marshal(v) followed by a line feed: one JSON Lines record, or a whole JSON file.
func Line(v any) ([]byte, error) {
	b, err := Marshal(v)
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

func decode(text []byte) (any, error) {
	dec := json.NewDecoder(bytes.NewReader(text))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		return nil, err
	}
	if len(bytes.TrimLeft(text[dec.InputOffset():], " \t\r\n")) > 0 {
		return nil, errors.New("canonjson: trailing data after the JSON value")
	}
	return v, nil
}

func write(b *bytes.Buffer, v any) error {
	switch x := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		b.WriteString(strconv.FormatBool(x))
	case string:
		writeString(b, x)
	case float64:
		s, err := FormatNumber(x)
		if err != nil {
			return err
		}
		b.WriteString(s)
	case int:
		return write(b, float64(x))
	case int64:
		return write(b, float64(x)) // JSON numbers are doubles: a large integer means the nearest one
	case json.Number:
		f, err := strconv.ParseFloat(string(x), 64)
		if err != nil {
			return fmt.Errorf("canonjson: number %s: %w", x, err)
		}
		return write(b, f)
	case json.RawMessage:
		inner, err := decode(x)
		if err != nil {
			return err
		}
		return write(b, inner)
	case []string:
		items := make([]any, len(x))
		for i, s := range x {
			items[i] = s
		}
		return write(b, items)
	case []any:
		b.WriteByte('[')
		for i, item := range x {
			if i > 0 {
				b.WriteByte(',')
			}
			if err := write(b, item); err != nil {
				return err
			}
		}
		b.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		slices.SortFunc(keys, compareUTF16)
		b.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				b.WriteByte(',')
			}
			writeString(b, k)
			b.WriteByte(':')
			if err := write(b, x[k]); err != nil {
				return err
			}
		}
		b.WriteByte('}')
	default:
		raw, err := json.Marshal(v)
		if err != nil {
			return fmt.Errorf("canonjson: %T: %w", v, err)
		}
		inner, err := decode(raw)
		if err != nil {
			return err
		}
		return write(b, inner)
	}
	return nil
}

// compareUTF16 orders strings by their UTF-16 code units, as Array.prototype.sort does.
func compareUTF16(a, b string) int {
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

// writeString escapes like JSON.stringify: \" \\ and \b \f \n \r \t, other control characters as
// \u00xx, every other character as literal UTF-8. Invalid UTF-8 cannot come from a JavaScript
// string; its bytes are written as \u00xx so that the output stays valid and deterministic.
func writeString(b *bytes.Buffer, s string) {
	const hexDigits = "0123456789abcdef"
	b.WriteByte('"')
	for len(s) > 0 {
		r, size := utf8.DecodeRuneInString(s)
		if r == utf8.RuneError && size == 1 {
			b.WriteString(`\u00`)
			b.WriteByte(hexDigits[s[0]>>4])
			b.WriteByte(hexDigits[s[0]&0xf])
			s = s[1:]
			continue
		}
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 {
				b.WriteString(`\u00`)
				b.WriteByte(hexDigits[r>>4])
				b.WriteByte(hexDigits[r&0xf])
			} else {
				b.WriteString(s[:size])
			}
		}
		s = s[size:]
	}
	b.WriteByte('"')
}

// FormatNumber formats a finite float64 as ECMAScript Number#toString does.
func FormatNumber(f float64) (string, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return "", fmt.Errorf("canonjson: %v has no JSON form", f)
	}
	if f == 0 {
		return "0", nil // -0 too
	}
	sign := ""
	if f < 0 {
		sign, f = "-", -f
	}
	mant, expText, _ := strings.Cut(strconv.FormatFloat(f, 'e', -1, 64), "e")
	exp, err := strconv.Atoi(expText)
	if err != nil {
		return "", err
	}
	digits := strings.Replace(mant, ".", "", 1)
	k, n := len(digits), exp+1 // value = 0.d1…dk × 10^n
	switch {
	case k <= n && n <= 21:
		return sign + digits + strings.Repeat("0", n-k), nil
	case 0 < n && n <= 21:
		return sign + digits[:n] + "." + digits[n:], nil
	case -6 < n && n <= 0:
		return sign + "0." + strings.Repeat("0", -n) + digits, nil
	}
	e, esign := n-1, "+"
	if e < 0 {
		e, esign = -e, "-"
	}
	if k == 1 {
		return sign + digits + "e" + esign + strconv.Itoa(e), nil
	}
	return sign + digits[:1] + "." + digits[1:] + "e" + esign + strconv.Itoa(e), nil
}
