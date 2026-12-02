package probe

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"time"
)

// Bundle files the probes append to (docs/specs/evidence-bundle.md). Each line is one JSON
// object; the line formats are described in docs/proposals/W4-contract.md.
const (
	FileSTUN      = "network/stun.jsonl"
	FileDNS       = "network/dns.jsonl"
	FileCSSProbes = "network/css-probes.jsonl"
	FileQUIC      = "network/quic.jsonl"
)

// Registry ids of the signals the probes record (registry/signals.yaml).
const (
	SignalICE      = "media.ice"
	SignalDNS      = "net.dns.resolver"
	SignalCSSProbe = "css.nojs-probes"
	SignalQUIC     = "net.http3.quic"
)

// Observation is one raw record produced by a probe server.
type Observation struct {
	// Token is the probe token the record belongs to, in canonical form. It is empty when the
	// probe could not attribute the record to a session (for example a STUN Binding request
	// from a source address that never authenticated).
	Token string
	// Signal is the registry id of the signal the record is evidence for.
	Signal string
	// File is the bundle path the record is appended to, such as FileSTUN.
	File string
	// Record is one JSON object. Sinks store it unchanged, as one line of File.
	Record json.RawMessage
}

// Sink receives probe observations. Implementations must be safe for concurrent use. Probes call
// Observe on their request path, so implementations should not block for long; an error is
// logged by the probe and the observation is dropped.
//
// The evidence-bundle writer (track W3) implements Sink: it appends Record as one line to File in
// the bundle of the session whose probe token is Token.
type Sink interface {
	Observe(ctx context.Context, obs Observation) error
}

// SinkFunc adapts a function to Sink.
type SinkFunc func(ctx context.Context, obs Observation) error

// Observe calls f.
func (f SinkFunc) Observe(ctx context.Context, obs Observation) error { return f(ctx, obs) }

// Discard is a Sink that drops every observation.
var Discard Sink = SinkFunc(func(context.Context, Observation) error { return nil })

var filePattern = regexp.MustCompile(`^network/[a-z0-9][a-z0-9._-]*\.jsonl$`)

// NewObservation marshals record and returns an observation for token. token may be empty
// (unattributed); otherwise it must be a well-formed probe token.
func NewObservation(token, signal, file string, record any) (Observation, error) {
	if token != "" {
		norm, ok := NormalizeToken(token)
		if !ok {
			return Observation{}, fmt.Errorf("probe: malformed token %q", token)
		}
		token = norm
	}
	if !filePattern.MatchString(file) {
		return Observation{}, fmt.Errorf("probe: invalid bundle file %q", file)
	}
	raw, err := json.Marshal(record)
	if err != nil {
		return Observation{}, fmt.Errorf("probe: marshal %s record: %w", file, err)
	}
	return Observation{Token: token, Signal: signal, File: file, Record: raw}, nil
}

// Timestamp formats t the way every probe record stores times: UTC, RFC 3339 with nanoseconds.
func Timestamp(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}
