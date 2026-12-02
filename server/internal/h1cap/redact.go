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

// Redacted records one replaced value in a capture's meta.
type Redacted struct {
	// Field is the header name as sent (lower case in HTTP/2), or "request-target" (HTTP/1) and
	// ":path" (HTTP/2) for the request target.
	Field string `json:"field"`
	// Cookie is the name of the cookie whose value was replaced.
	Cookie string `json:"cookie,omitempty"`
	// Length counts the characters replaced.
	Length int `json:"length"`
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

// RedactValue applies the policy to the value of the field named name. place maps each replaced
// byte to its placeholder; the result has the same length as value. It returns the value
// unchanged when the policy does not cover the field.
func (p Policy) RedactValue(name, value string, place func(byte) byte) (string, []Redacted) {
	b := []byte(value)
	var out []Redacted
	switch {
	case p.Cookies && strings.EqualFold(name, "cookie"):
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
				from, cookie := crumb[0], ""
				if eq := bytes.IndexByte(b[crumb[0]:crumb[1]], '='); eq >= 0 {
					cookie, from = string(b[crumb[0]:crumb[0]+eq]), crumb[0]+eq+1
				}
				if n := replace(b, from, crumb[1], place); n > 0 {
					out = append(out, Redacted{Field: name, Cookie: cookie, Length: n})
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
		if n := replace(b, from, v[1], place); n > 0 {
			out = append(out, Redacted{Field: name, Length: n})
		}
	}
	return string(b), out
}

// RedactTarget applies the policy's Target pattern to a request target; field names it in the
// records ("request-target" or ":path").
func (p Policy) RedactTarget(field, target string, place func(byte) byte) (string, []Redacted) {
	if p.Target == nil {
		return target, nil
	}
	b := []byte(target)
	var out []Redacted
	for _, m := range p.Target.FindAllSubmatchIndex(b, -1) {
		from, to := m[0], m[1]
		if len(m) >= 4 && m[2] >= 0 {
			from, to = m[2], m[3]
		}
		if n := replace(b, from, to, place); n > 0 {
			out = append(out, Redacted{Field: field, Length: n})
		}
	}
	return string(b), out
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

func replace(b []byte, from, to int, place func(byte) byte) int {
	for i := from; i < to; i++ {
		b[i] = place(b[i])
	}
	return max(0, to-from)
}

func placeX(byte) byte { return Placeholder }

// Redact applies the policy to an HTTP/1 request head, complete or cut off, and returns a copy
// with every covered value replaced byte for byte by Placeholder. Lines whose field is covered
// and that continue on folded lines have the folded content replaced too.
func (p Policy) Redact(head []byte) ([]byte, []Redacted) {
	out := bytes.Clone(head)
	var red []Redacted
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
				t, r := p.RedactTarget("request-target", string(out[from:to]), placeX)
				copy(out[from:to], t)
				red = append(red, r...)
			}
		case out[pos] == ' ' || out[pos] == '\t': // obsolete line folding
			line++
			if folding {
				v := trimRange(out, pos, content)
				if n := replace(out, v[0], v[1], placeX); n > 0 {
					red = append(red, Redacted{Field: "folded", Length: n})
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
			v, r := p.RedactValue(name, string(out[from:content]), placeX)
			copy(out[from:content], v)
			red = append(red, r...)
		}
		pos = end + 1
	}
	return out, red
}
