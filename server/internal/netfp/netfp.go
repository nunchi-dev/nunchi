// Package netfp reproduces published network fingerprints from raw captures (plan §5.8,
// fidelity grade A): JA3, JA3N, JA4, PeetPrint, the Akamai HTTP/2 fingerprint and the p0f v3
// TCP signature. The capture server and the recompute tooling call the same functions, so a value
// in derived/fingerprints.json can always be rebuilt bit for bit from the files under network/.
//
// Every adapter returns {value, components, missing}: value is nil when a required capture is
// missing, and missing names the registry signals that were not available.
//
// JA4+ methods other than JA4 itself (JA4H, JA4T, JA4L, ...) are published under the FoxIO
// License 1.1. They are registered here as disabled and are not computed until the licence has
// been reviewed; the raw features they need are stored regardless (header order, SYN window and
// options, round-trip samples).
package netfp

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"slices"
	"strconv"
	"strings"
)

// Registry signal ids the adapters read.
const (
	SignalTLSClientHello = "net.tls.clienthello"
	SignalHTTP2Frames    = "net.http2.frames"
	SignalHTTPHeaders    = "net.http.headers"
	SignalTCPSYN         = "net.tcp.syn"
	SignalRTT            = "net.rtt"
	SignalHTTP3QUIC      = "net.http3.quic"
)

// Transports of the connections that give an adapter its session-level value.
const (
	TransportTCP  = "tcp"
	TransportQUIC = "quic"
)

// Result is the output of one adapter.
type Result struct {
	// Value is the fingerprint, or nil when a required input is missing.
	Value *string `json:"value"`
	// Components are the intermediate strings the value is built from.
	Components map[string]any `json:"components,omitempty"`
	// Missing lists the registry signals whose captures were not available.
	Missing []string `json:"missing"`
}

// Adapter describes one reproduced fingerprint.
type Adapter struct {
	// ID is the output name used in derived/fingerprints.json and manifest.algorithms.
	ID string `json:"id"`
	// Algo versions the derivation (manifest.algorithms value); bump it when the output changes.
	Algo string `json:"algo"`
	// Target names the published algorithm and the reference it is checked against.
	Target string `json:"target"`
	// Fidelity is the plan §5.8 grade.
	Fidelity string `json:"fidelity"`
	// SpecLicense is the licence under which the algorithm is published.
	SpecLicense string `json:"specLicense"`
	// Requires lists the registry signals the adapter reads.
	Requires []string `json:"requires"`
	// Enabled is false for adapters that are not computed (licence review pending).
	Enabled bool `json:"enabled"`
	// Transport is the kind of connection whose value derived/network.json takes: that of the first
	// such connection, in network/connections.jsonl order, that gives the adapter a value.
	Transport string `json:"transport"`

	compute func(*Inputs) Result
}

// Compute runs the adapter. Disabled adapters return a nil value.
func (a *Adapter) Compute(in *Inputs) Result {
	if !a.Enabled || a.compute == nil {
		return Result{Missing: []string{}}
	}
	return a.compute(in)
}

var adapters = []*Adapter{
	{
		ID: "ja3", Algo: "ja3-v1", Fidelity: "A", SpecLicense: "BSD-3-Clause", Enabled: true,
		Target:   "JA3 (github.com/salesforce/ja3, python/ja3.py): MD5 of version,ciphers,extensions,groups,point formats; GREASE removed",
		Requires: []string{SignalTLSClientHello}, compute: computeJA3,
	},
	{
		ID: "ja3n", Algo: "ja3n-v1", Fidelity: "A", SpecLicense: "BSD-3-Clause", Enabled: true,
		Target:   "JA3N: JA3 with the extension list sorted numerically (registry net.tls.clienthello), stable under Chrome's extension shuffling",
		Requires: []string{SignalTLSClientHello}, compute: computeJA3N,
	},
	{
		ID: "ja4", Algo: "ja4-v1", Fidelity: "A", SpecLicense: "BSD-3-Clause", Enabled: true,
		Target:   "JA4 TLS client fingerprint (github.com/FoxIO-LLC/ja4, technical_details/JA4.md) of TLS over TCP (protocol t); checked against Wireshark's tls.handshake.ja4",
		Requires: []string{SignalTLSClientHello}, compute: computeJA4TCP,
	},
	{
		ID: "ja4Quic", Algo: "ja4-v1", Fidelity: "A", SpecLicense: "BSD-3-Clause", Enabled: true, Transport: TransportQUIC,
		Target:   "JA4 of the ClientHello in QUIC Initial packets (protocol q): the net.http3.quic derived name, apart from ja4 because derived/network.json keys are flat",
		Requires: []string{SignalHTTP3QUIC}, compute: computeJA4QUIC,
	},
	{
		ID: "peetprint", Algo: "peetprint-v1", Fidelity: "A", SpecLicense: "unspecified (format published by tls.peet.ws)",
		Enabled:  true,
		Target:   "PeetPrint as reported by tls.peet.ws (TrackMe): MD5 of versions|ALPN|groups|sigalgs|PSK mode|cert compression|ciphers|sorted extensions",
		Requires: []string{SignalTLSClientHello}, compute: computePeetPrint,
	},
	{
		ID: "akamaiH2", Algo: "akamai-h2-v1", Fidelity: "A", SpecLicense: "unspecified (Akamai white paper, Black Hat EU 2017)",
		Enabled:  true,
		Target:   "Akamai HTTP/2 fingerprint S|WU|P|PS as reported by tls.peet.ws (TrackMe): first SETTINGS, first WINDOW_UPDATE, PRIORITY frames with weight+1, pseudo-header order",
		Requires: []string{SignalHTTP2Frames}, compute: computeAkamai,
	},
	{
		ID: "p0f", Algo: "p0f-v1", Fidelity: "A", SpecLicense: "LGPL (p0f v3); the p0f.fp signature database is not bundled",
		Enabled:  true,
		Target:   "p0f 3.09b raw_sig of the TCP SYN (fp_tcp.c dump_sig with process.c parsing rules)",
		Requires: []string{SignalTCPSYN}, compute: computeP0F,
	},
	{
		// Cookie values are redacted before a request head is stored (h1cap, h2cap), and derived
		// files are computed from the stored bytes. JA4H's sections a to c read only what the
		// stored bytes keep exactly (method, version, header names and order, cookie and referer
		// presence, cookie names), so they are JA4H's own, grade A; section d hashes cookie values
		// and is not computed. They need the full header list: a head that the capture or the
		// decoder cut (Request.Complete and HeaderBlock.Complete false, FieldsOmitted over 0)
		// gives no value.
		ID: "ja4h", Algo: "ja4h-abc-v1", Fidelity: "A", SpecLicense: "FoxIO-1.1", Enabled: false,
		Target: "JA4H HTTP client fingerprint (FoxIO), sections a_b_c of the stored request head, as JA4H " +
			"computes them. Section d hashes cookie values, which captures do not keep, so it is not " +
			"computed. Not computed until the FoxIO License 1.1 is reviewed",
		Requires: []string{SignalHTTPHeaders},
	},
	{
		ID: "ja4t", Algo: "ja4t-v1", Fidelity: "A", SpecLicense: "FoxIO-1.1", Enabled: false,
		Target:   "JA4T TCP client fingerprint (FoxIO); not computed until the FoxIO License 1.1 is reviewed",
		Requires: []string{SignalTCPSYN},
	},
	{
		ID: "ja4l", Algo: "ja4l-v1", Fidelity: "A", SpecLicense: "FoxIO-1.1", Enabled: false,
		Target:   "JA4L light-distance fingerprint (FoxIO); not computed until the FoxIO License 1.1 is reviewed",
		Requires: []string{SignalRTT},
	},
}

func init() {
	for _, a := range adapters {
		if a.Transport == "" {
			a.Transport = TransportTCP
		}
	}
}

// Adapters returns every registered adapter, enabled or not, in a fixed order.
func Adapters() []*Adapter { return slices.Clone(adapters) }

// Lookup returns the adapter with the given ID.
func Lookup(id string) (*Adapter, bool) {
	for _, a := range adapters {
		if a.ID == id {
			return a, true
		}
	}
	return nil, false
}

// ComputeAll runs every enabled adapter. Adapters whose inputs are all missing are reported with
// a nil value, so the output always has the same keys.
func ComputeAll(in *Inputs) map[string]Result {
	out := make(map[string]Result, len(adapters))
	for _, a := range adapters {
		if a.Enabled {
			out[a.ID] = a.Compute(in)
		}
	}
	return out
}

// Algorithms returns the manifest.algorithms entries of the enabled adapters.
func Algorithms() map[string]string {
	out := make(map[string]string, len(adapters))
	for _, a := range adapters {
		if a.Enabled {
			out[a.ID] = a.Algo
		}
	}
	return out
}

func missing(signals ...string) Result {
	return Result{Missing: signals}
}

func value(v string, components map[string]any) Result {
	return Result{Value: &v, Components: components, Missing: []string{}}
}

func md5Hex(s string) string {
	sum := md5.Sum([]byte(s))
	return hex.EncodeToString(sum[:])
}

func sha256Hex12(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:12]
}

func joinDec[T ~uint8 | ~uint16 | ~uint32 | ~int](values []T, sep string) string {
	parts := make([]string, len(values))
	for i, v := range values {
		parts[i] = strconv.FormatUint(uint64(v), 10)
	}
	return strings.Join(parts, sep)
}
