// Package canonjson writes canonical JSON, the one serialisation of every JSON document and JSON
// Lines record in an evidence bundle (docs/specs/evidence-bundle.md, "Canonical JSON"): RFC 8785
// with object members sorted by UTF-16 code units, no insignificant whitespace, numbers as
// ECMAScript Number#toString writes them and strings escaped as JSON.stringify escapes them. It is
// also the form of envDigest (docs/specs/dedup.md). Every writer of canonical JSON (the SDK, this
// package, the analysis pipeline) emits the members itself rather than relying on its language's
// encoder, and the shared vectors check that equal values give equal bytes.
//
// encoding/json is not canonical: it escapes <, >, & and U+2028/U+2029 and keeps struct field
// order. Use Marshal and Canonicalize for anything that goes into a bundle.
//
// RFC 8785 builds on I-JSON, which requires valid Unicode. Invalid UTF-8 (UTF-8-encoded surrogates
// included) and unpaired surrogate escapes such as "\ud800" are errors, never replaced, because
// JavaScript, Python and Go would each canonicalise them differently.
package canonjson

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Text is JSON that is in canonical form already: Marshal copies it as it is.
type Text []byte

// Marshal returns the canonical JSON of v. It accepts what json.Unmarshal into any produces (with
// or without UseNumber) and int, int64, []string and json.RawMessage; any other value, structs
// included, is normalised through encoding/json first, which writes invalid UTF-8 in struct fields
// as U+FFFD. Integers are JSON numbers, that is doubles: one above 2^53 becomes the nearest double.
func Marshal(v any) ([]byte, error) {
	var b bytes.Buffer
	if err := write(&b, v); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

// Canonicalize parses one JSON value and returns its canonical form. The text must pass Check.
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

// MaxDepth bounds the nesting of arrays and objects in a bundle file (docs/specs/evidence-bundle.md,
// "Limits on bundle files"). Signal values are a few levels deep; a deeper document is refused
// rather than stored, so that every reader of a bundle (Go, TypeScript and Python, whose recursion
// limits differ) can read all of it.
const MaxDepth = 64

// Check is CheckDepth with MaxDepth.
func Check(text []byte) error { return CheckDepth(text, MaxDepth) }

// CheckDepth reports whether JSON text can be canonicalised without loss: it must be valid UTF-8,
// hold no unpaired surrogate escape, and nest arrays and objects at most maxDepth levels ("[]" is
// one level). Go's decoder would silently turn invalid text into U+FFFD, while JavaScript and
// Python keep a lone surrogate. CheckDepth does not validate the JSON syntax.
func CheckDepth(text []byte, maxDepth int) error {
	if !utf8.Valid(text) {
		return errors.New("canonjson: the text is not valid UTF-8")
	}
	inString, depth := false, 0
	for i := 0; i < len(text); i++ {
		switch c := text[i]; {
		case c == '"':
			inString = !inString
		case !inString && (c == '[' || c == '{'):
			if depth++; depth > maxDepth {
				return fmt.Errorf("canonjson: arrays and objects nested deeper than %d levels at byte %d", maxDepth, i)
			}
		case !inString && (c == ']' || c == '}'):
			depth--
		case c == '\\' && inString && i+1 < len(text):
			if text[i+1] != 'u' {
				i++ // a two-character escape
				continue
			}
			u, ok := hex4(text, i+2)
			switch {
			case !ok:
				i++ // malformed: the decoder reports it
			case u >= 0xd800 && u <= 0xdbff:
				low, ok := uint16(0), false
				if i+7 < len(text) && text[i+6] == '\\' && text[i+7] == 'u' {
					low, ok = hex4(text, i+8)
				}
				if !ok || low < 0xdc00 || low > 0xdfff {
					return fmt.Errorf("canonjson: unpaired surrogate escape \\u%04x at byte %d", u, i)
				}
				i += 11
			case u >= 0xdc00 && u <= 0xdfff:
				return fmt.Errorf("canonjson: unpaired surrogate escape \\u%04x at byte %d", u, i)
			default:
				i += 5
			}
		}
	}
	return nil
}

// hex4 reads four hexadecimal digits at text[at:].
func hex4(text []byte, at int) (uint16, bool) {
	if at+4 > len(text) {
		return 0, false
	}
	v, err := strconv.ParseUint(string(text[at:at+4]), 16, 16)
	return uint16(v), err == nil
}

func decode(text []byte) (any, error) {
	if err := Check(text); err != nil {
		return nil, err
	}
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
		return writeString(b, x)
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
	case Text:
		b.Write(x)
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
			if err := writeString(b, k); err != nil {
				return err
			}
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

// compareUTF16 orders strings by their UTF-16 code units, as Array.prototype.sort does. UTF-8 orders
// them in the same way, but for the characters U+E000 to U+FFFF: in UTF-16 the surrogates of every
// character after U+FFFF come before them.
func compareUTF16(a, b string) int {
	i, n := 0, min(len(a), len(b))
	for i < n && a[i] == b[i] {
		i++
	}
	if i == n {
		return cmp.Compare(len(a), len(b))
	}
	for i > 0 && !utf8.RuneStart(a[i]) { // the bytes before i are the same in both
		i--
	}
	ra, _ := utf8.DecodeRuneInString(a[i:])
	rb, _ := utf8.DecodeRuneInString(b[i:])
	return cmp.Compare(utf16Order(ra), utf16Order(rb))
}

// utf16Order maps a character to its place in the order of UTF-16 code units.
func utf16Order(r rune) rune {
	if r >= 0xe000 && r <= 0xffff {
		return r + utf8.MaxRune
	}
	return r
}

// writeString escapes like JSON.stringify: \" \\ and \b \f \n \r \t, other control characters as
// \u00xx, every other character as literal UTF-8. A string that is not valid UTF-8 is an error.
func writeString(b *bytes.Buffer, s string) error {
	const hexDigits = "0123456789abcdef"
	if !utf8.ValidString(s) {
		return fmt.Errorf("canonjson: string %q is not valid UTF-8", s)
	}
	b.WriteByte('"')
	for len(s) > 0 {
		r, size := utf8.DecodeRuneInString(s)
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
	return nil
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
