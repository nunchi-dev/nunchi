package probe

import (
	"crypto/sha256"
	"encoding/hex"
	"unicode/utf8"
)

// Cut describes a recorded value that was cut short. The size and the SHA-256 of the whole value
// identify it, so two records can still be compared on it.
type Cut struct {
	// Size is the length of the whole value in bytes.
	Size int `json:"size"`
	// SHA256 is the hex SHA-256 of the whole value.
	SHA256 string `json:"sha256"`
}

// CutString returns s when its JSON form is at most max bytes long (without the quotes), and
// otherwise the longest prefix of whole characters that fits, with a Cut describing all of s.
//
// Probe records hold strings a client chooses (header values, request paths). Cutting them keeps
// every record under MaxObservationBytes whatever a client sends; the limit counts JSON bytes
// because one byte of input can take six in JSON (a control character, an invalid byte, or one of
// <, > and &).
func CutString(s string, max int) (string, *Cut) {
	n := 0 // upper bound of the JSON bytes of s[:i]
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		cost := size
		switch {
		case r == utf8.RuneError && size == 1, r < 0x20, r == '<', r == '>', r == '&', r == ' ', r == ' ':
			cost = 6 // \uXXXX
		case r == '"', r == '\\':
			cost = 2
		}
		if n+cost > max {
			sum := sha256.Sum256([]byte(s))
			return s[:i], &Cut{Size: len(s), SHA256: hex.EncodeToString(sum[:])}
		}
		n += cost
		i += size
	}
	return s, nil
}

// Cuts lists the values of a record that were cut, by member name ("path", "headers.user-agent").
type Cuts map[string]Cut

// String returns s cut to max JSON bytes (see CutString) and notes a cut under name.
func (c *Cuts) String(name, s string, max int) string {
	out, cut := CutString(s, max)
	if cut != nil {
		if *c == nil {
			*c = Cuts{}
		}
		(*c)[name] = *cut
	}
	return out
}
