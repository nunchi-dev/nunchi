package h1cap

import (
	"bytes"
	"regexp"
	"strings"
)

// Policy says which parts of a request head carry credentials. Captures replace them before they
// leave the capture package, so the store, evidence bundles and GET /conn never hold a live
// credential: the one exception to lossless raw capture (ADR 0002). Everything a fingerprint
// reads stays: header names with their case and order, separators, line endings, and the length
// of every value, character for character.
type Policy struct {
	// Cookies replaces the value of every cookie in Cookie headers. Cookie names and the
	// separators stay. A capture origin receives its own cookies (nunchi_sid, nunchi_vid) and
	// possibly site-wide cookies of other services, which are credentials too.
	Cookies bool
	// Headers lists header names, in lower case, whose values are replaced. For Authorization
	// and Proxy-Authorization the scheme stays.
	Headers []string
	// Target matches secrets in the request target (an HTTP/1 request line, an HTTP/2 :path):
	// each match's first submatch, or the whole match without one, is replaced.
	Target *regexp.Regexp
}

// DefaultPolicy is the capture server's policy: every cookie value, the credentials of
// Authorization and Proxy-Authorization, Nunchi-Nonce, and page nonces (n_ or n- followed by 32
// hex digits, or fewer where a capture cuts the target off) in the request target, where probe
// URLs carry them.
var DefaultPolicy = Policy{
	Cookies: true,
	Headers: []string{"authorization", "proxy-authorization", "nunchi-nonce"},
	Target:  regexp.MustCompile(`\bn[_-]([0-9a-f]{32}|[0-9a-f]{1,31}$)`),
}

// Redacted records one replaced value; a Report lists them for a capture's meta.
type Redacted struct {
	// Field is the header name as sent (lower case in HTTP/2), "request-target" (HTTP/1) or
	// ":path" (HTTP/2) for the request target, or "folded" for a folded line.
	Field string `json:"field"`
	// Cookie is the name of the cookie whose value was replaced, cut to its first MaxCookieName
	// bytes.
	Cookie string `json:"cookie,omitempty"`
	// Length counts the characters replaced.
	Length int `json:"length"`
}

// MaxRedacted bounds the entries of a Report. A request head can hold thousands of cookies;
// past the first MaxRedacted, replaced values are only counted.
const MaxRedacted = 64

// MaxCookieName bounds the bytes of a cookie name that a Redacted entry keeps.
const MaxCookieName = 64

// A Report records what a Policy replaced in one capture, for the capture's meta. Its size does
// not grow with the capture. Every covered value is replaced, whether the Report lists it or not.
type Report struct {
	// Redacted lists the first MaxRedacted replaced values, in capture order.
	Redacted []Redacted
	// Omitted sums up the replaced values past those. Store it next to Redacted (as
	// "redactedOmitted", for example) so that a cut list can be told from a complete one.
	Omitted Omitted
}

// Omitted sums up the replaced values that a Report does not list.
type Omitted struct {
	// Values counts them.
	Values int `json:"values"`
	// Length counts their characters.
	Length int `json:"length"`
}

// add records a replaced value of length characters in field; cookie is its cookie's name, if
// any. A nil Report records nothing.
func (r *Report) add(field string, cookie []byte, length int) {
	switch {
	case r == nil:
	case len(r.Redacted) < MaxRedacted:
		cookie = cookie[:min(len(cookie), MaxCookieName)]
		r.Redacted = append(r.Redacted, Redacted{Field: field, Cookie: string(cookie), Length: length})
	default:
		r.Omitted.Values++
		r.Omitted.Length += length
	}
}

// Placeholder is the character that replaces each redacted byte of an HTTP/1 head and of an HPACK
// literal that is not Huffman-coded.
const Placeholder = 'x'

func (p Policy) header(name string) bool {
	for _, h := range p.Headers {
		if strings.EqualFold(h, name) {
			return true
		}
	}
	return false
}

// Applies reports whether the policy replaces anything in a field named name.
func (p Policy) Applies(name string) bool {
	return (p.Cookies && strings.EqualFold(name, "cookie")) || p.header(name)
}

// A Fill writes the placeholders of a value whose spans a Policy replaces. spans are [from, to)
// ranges of b in increasing order that do not overlap; a Fill overwrites every byte inside them
// and none outside. What it writes may depend on the number of bytes in the spans and on the
// bytes outside them, never on the bytes it overwrites. A nil Fill writes Placeholder.
type Fill func(b []byte, spans [][2]int)

func (f Fill) apply(b []byte, spans [][2]int) {
	if f == nil {
		f = fillPlaceholder
	}
	f(b, spans)
}

// fillPlaceholder writes Placeholder into every span: the Fill of HTTP/1 heads and of HPACK
// literals that are not Huffman-coded.
func fillPlaceholder(b []byte, spans [][2]int) {
	for _, s := range spans {
		for i := s[0]; i < s[1]; i++ {
			b[i] = Placeholder
		}
	}
}

// RedactValue applies the policy to the value of the field named name and returns the result,
// which has the same length: value itself when the policy covers nothing in it. fill writes the
// replaced spans, all at once (nil: Placeholder), and report, if not nil, records them.
func (p Policy) RedactValue(name, value string, fill Fill, report *Report) string {
	b := []byte(value)
	var spans [][2]int
	switch {
	case p.Cookies && strings.EqualFold(name, "cookie"):
		spans = make([][2]int, 0, bytes.Count(b, []byte{';'})+1) // a span per cookie at most
		start := 0
		for start <= len(b) {
			end := bytes.IndexByte(b[start:], ';')
			if end < 0 {
				end = len(b)
			} else {
				end += start
			}
			crumb := trimRange(b, start, end)
			if crumb[0] < crumb[1] {
				from, cookie := crumb[0], []byte(nil)
				if eq := bytes.IndexByte(b[crumb[0]:crumb[1]], '='); eq >= 0 {
					cookie, from = b[crumb[0]:crumb[0]+eq], crumb[0]+eq+1
				}
				if from < crumb[1] {
					spans = append(spans, [2]int{from, crumb[1]})
					report.add(name, cookie, crumb[1]-from)
				}
			}
			start = end + 1
		}
	case p.header(name):
		v := trimRange(b, 0, len(b))
		from := v[0]
		if strings.EqualFold(name, "authorization") || strings.EqualFold(name, "proxy-authorization") {
			if sp := bytes.IndexAny(b[v[0]:v[1]], " \t"); sp >= 0 {
				from = trimRange(b, v[0]+sp, v[1])[0] // keep the scheme
			}
		}
		if from < v[1] {
			spans = append(spans, [2]int{from, v[1]})
			report.add(name, nil, v[1]-from)
		}
	}
	if len(spans) == 0 {
		return value
	}
	fill.apply(b, spans)
	return string(b)
}

// RedactTarget applies the policy's Target pattern to a request target and returns the result, as
// RedactValue does; field names the target in report ("request-target" or ":path").
func (p Policy) RedactTarget(field, target string, fill Fill, report *Report) string {
	if p.Target == nil {
		return target
	}
	b := []byte(target)
	var spans [][2]int
	for _, m := range p.Target.FindAllSubmatchIndex(b, -1) {
		from, to := m[0], m[1]
		if len(m) >= 4 && m[2] >= 0 {
			from, to = m[2], m[3]
		}
		if from < to {
			spans = append(spans, [2]int{from, to})
			report.add(field, nil, to-from)
		}
	}
	if len(spans) == 0 {
		return target
	}
	fill.apply(b, spans)
	return string(b)
}

// trimRange returns [from, to) without surrounding spaces and tabs.
func trimRange(b []byte, from, to int) [2]int {
	for from < to && (b[from] == ' ' || b[from] == '\t') {
		from++
	}
	for to > from && (b[to-1] == ' ' || b[to-1] == '\t') {
		to--
	}
	return [2]int{from, to}
}

// Redact applies the policy to an HTTP/1 request head, complete or cut off, and returns a copy
// with every covered value replaced byte for byte by Placeholder, and the Report of what it
// replaced. Lines whose field is covered and that continue on folded lines have the folded
// content replaced too.
func (p Policy) Redact(head []byte) ([]byte, Report) {
	out := bytes.Clone(head)
	var report Report
	pos, line, folding := 0, 0, false
	for pos < len(out) {
		end := bytes.IndexByte(out[pos:], '\n')
		if end < 0 {
			end = len(out)
		} else {
			end += pos
		}
		content := end
		if content > pos && out[content-1] == '\r' {
			content--
		}
		switch {
		case content == pos && line == 0: // an empty line before the request line
		case content == pos:
			// The end of the head. A Capturer stops here; bytes that follow (a pipelined request
			// in arbitrary input) are treated as another head, so no input escapes the policy.
			line, folding = 0, false
		case line == 0:
			line++
			sp1 := bytes.IndexByte(out[pos:content], ' ')
			if sp1 >= 0 {
				from := pos + sp1 + 1
				to := content
				if sp2 := bytes.IndexByte(out[from:content], ' '); sp2 >= 0 {
					to = from + sp2
				}
				copy(out[from:to], p.RedactTarget("request-target", string(out[from:to]), nil, &report))
			}
		case out[pos] == ' ' || out[pos] == '\t': // obsolete line folding
			line++
			if folding {
				if v := trimRange(out, pos, content); v[0] < v[1] {
					fillPlaceholder(out, [][2]int{v})
					report.add("folded", nil, v[1]-v[0])
				}
			}
		default:
			line++
			folding = false
			colon := bytes.IndexByte(out[pos:content], ':')
			if colon <= 0 {
				break
			}
			name := string(out[pos : pos+colon])
			if !p.Applies(name) {
				break
			}
			folding = true
			from := pos + colon + 1
			copy(out[from:content], p.RedactValue(name, string(out[from:content]), nil, &report))
		}
		pos = end + 1
	}
	return out, report
}
