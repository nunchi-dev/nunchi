package probe

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Registry ids of the signals the probes record (registry/signals.yaml).
const (
	SignalICE      = "media.ice"
	SignalDNS      = "net.dns.resolver"
	SignalCSSProbe = "css.nojs-probes"
	SignalQUIC     = "net.http3.quic"
)

// Observation kinds of the probes: each becomes network/<kind>.jsonl in the session's bundle.
// dns and stun are reserved for W4 in store; QUIC first flights are captures
// (store.CaptureQUICInitial).
const (
	KindSTUN      = store.ObservationSTUN
	KindDNS       = store.ObservationDNS
	KindCSSProbes = "css-probes"
)

// MaxNonceLen is the longest nonce that fits in one DNS label.
const MaxNonceLen = 63

// ValidNonce reports whether a page nonce can travel through every probe: lowercase letters and
// digits in groups joined by single underscores, as store.NewID("n") produces, at most one DNS
// label long. Probes reject anything else before touching the store.
func ValidNonce(nonce string) bool {
	if nonce == "" || len(nonce) > MaxNonceLen || nonce[0] == '_' || nonce[len(nonce)-1] == '_' {
		return false
	}
	prev := byte(0)
	for i := 0; i < len(nonce); i++ {
		c := nonce[i]
		switch {
		case c >= 'a' && c <= 'z', c >= '0' && c <= '9':
		case c == '_' && prev != '_':
		default:
			return false
		}
		prev = c
	}
	return true
}

// Label returns the DNS label that carries nonce: underscores, which host names cannot contain,
// become hyphens. It returns false for nonces that ValidNonce rejects.
func Label(nonce string) (string, bool) {
	if !ValidNonce(nonce) {
		return "", false
	}
	return strings.ReplaceAll(nonce, "_", "-"), true
}

// NonceFromLabel reverses Label. Resolvers may randomise the letter case of query names (0x20
// encoding), so any case is accepted.
func NonceFromLabel(label string) (string, bool) {
	if strings.Contains(label, "_") {
		return "", false // Label never produces one
	}
	nonce := strings.ReplaceAll(strings.ToLower(label), "-", "_")
	if !ValidNonce(nonce) {
		return "", false
	}
	return nonce, true
}

// Observe builds a store.Observation of kind for signal with data marshalled as its JSON object.
func Observe(kind, signal string, at time.Time, connID, nonce string, data any) (store.Observation, error) {
	raw, err := json.Marshal(data)
	if err != nil {
		return store.Observation{}, err
	}
	return store.Observation{Kind: kind, Signal: signal, At: at.UTC(), ConnID: connID, Nonce: nonce, Data: raw}, nil
}

// Data returns the probe record of one network/<kind>.jsonl line: the "data" member of a
// store.Observation line, or the line itself when it is a bare record.
func Data(line []byte) json.RawMessage {
	var obs struct {
		Data json.RawMessage `json:"data"`
	}
	if json.Unmarshal(line, &obs) == nil && len(obs.Data) > 0 && obs.Data[0] == '{' {
		return obs.Data
	}
	return line
}
