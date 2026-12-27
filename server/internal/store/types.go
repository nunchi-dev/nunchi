package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"sync/atomic"
	"time"
)

// Capture kinds recorded per connection. Each becomes a file under network/ in the session's
// evidence bundle (docs/specs/evidence-bundle.md).
const (
	CaptureSYN            = "syn"             // raw IP packet of the TCP SYN, kept in network/syn.pcapng
	CaptureTLSClientHello = "tls-clienthello" // ClientHello handshake message, records reassembled
	CaptureHTTP2Preface   = "h2-preface"      // HTTP/2 client preface and initial frames
	CaptureHTTP1Request   = "h1-request"      // raw HTTP/1.1 request head
	// CaptureTLSRecords keeps the bytes read from a TLS connection when the ClientHello could not
	// be read from them (tlscap.Peek failed), at most MaxTLSRecords.
	CaptureTLSRecords  = "tls-records"
	CaptureQUICInitial = "quic-initial" // QUIC Initial CRYPTO data and transport parameters (W4)
	// CaptureHTTP3Settings is the start of the client's HTTP/3 control stream: its stream type and
	// its first frame, the SETTINGS frame.
	CaptureHTTP3Settings = "h3-settings"
)

// MaxTLSRecords bounds a tls-records capture: a ClientHello body of 64 KiB with its record and
// handshake headers fits, and anything beyond adds nothing a parser needs.
const MaxTLSRecords = 80 << 10

// Observation kinds with a fixed meaning. Probe modules may add kinds; each kind K becomes
// network/K.jsonl.
const (
	ObservationTLS  = "tls"  // handshake outcome of a connection
	ObservationRTT  = "rtt"  // round-trip sample (TCP_INFO, TLS, WebSocket)
	ObservationDNS  = "dns"  // resolver probe (W4 dnsauth)
	ObservationSTUN = "stun" // STUN/TURN transaction (W4 stun)
)

// Conn identifies one transport connection accepted by the capture server.
type Conn struct {
	ID string `json:"connId"`
	// Transport is "tcp" or "quic".
	Transport string `json:"transport"`
	// Listener names the front listener that accepted it ("tls", "plain", "quic").
	Listener   string    `json:"listener,omitempty"`
	Local      string    `json:"local"`
	Remote     string    `json:"remote"`
	AcceptedAt time.Time `json:"acceptedAt"`
}

// Capture is one raw capture of a connection; the content is in Blobs under SHA256.
type Capture struct {
	Kind      string    `json:"kind"`
	SHA256    string    `json:"sha256"`
	MediaType string    `json:"mediaType"`
	Bytes     int64     `json:"bytes"`
	At        time.Time `json:"at"`
	// Meta holds kind-specific details, for example the TLS record layout or a truncation flag.
	Meta json.RawMessage `json:"meta,omitempty"`
}

// Observation is a small structured record: a round-trip sample, a handshake outcome, a DNS or
// STUN probe result. Data is one JSON object and becomes one line of network/<Kind>.jsonl.
type Observation struct {
	Kind string `json:"kind"`
	// Signal is the registry id the observation belongs to, for example "net.dns.resolver".
	Signal string          `json:"signal,omitempty"`
	At     time.Time       `json:"at"`
	ConnID string          `json:"connId,omitempty"`
	Nonce  string          `json:"nonce,omitempty"`
	Data   json.RawMessage `json:"data"`
	// Minor marks one that no reader draws a conclusion from: when it is not stored, its session
	// does not count it among the observations that it lacks (Store.DroppedObservations).
	Minor bool `json:"-"`
}

// NewID returns prefix + "_" + 32 random lowercase hex characters (128 bits).
func NewID(prefix string) string {
	var b [16]byte
	if src := idSource.Load(); src != nil {
		if _, err := io.ReadFull(*src, b[:]); err != nil {
			panic("store: the ID source failed: " + err.Error())
		}
	} else if _, err := rand.Read(b[:]); err != nil {
		panic("store: crypto/rand failed: " + err.Error())
	}
	return prefix + "_" + hex.EncodeToString(b[:])
}

// idSource is where NewID reads its bits instead of crypto/rand (SetIDSource); nil means
// crypto/rand.
var idSource atomic.Pointer[io.Reader]

// SetIDSource makes NewID read its bits from r instead of crypto/rand until the returned function
// restores crypto/rand. It is for tests that keep the bundles they seal, so that sealing them again
// gives the same ids and the same files. r must be safe for concurrent reads. A server never calls
// it: its ids must be unpredictable.
func SetIDSource(r io.Reader) (restore func()) {
	idSource.Store(&r)
	return func() { idSource.Store(nil) }
}

// SeriesRecorder is a Recorder whose store numbers and bounds a nonce's series of observations
// (Store.ObserveNonceSeries): DNS queries and fetches of a resolver probe, numbered in the order
// they are stored and from at most maxDistinct resolver networks, whichever instance records them.
// Probe modules find it with a type assertion.
type SeriesRecorder interface {
	ObserveNonceSeries(ctx context.Context, nonce string, obs Observation, series, distinct string, maxDistinct int) error
}

// Recorder is the extension point for capture and probe modules (track W4: stun, dnsauth,
// cssprobe, quiccap). Modules receive a Recorder from nunchi-server and attach their evidence to
// connections and sessions through it; the server turns it into evidence-bundle files.
type Recorder interface {
	// OpenConn registers a connection before its captures are added.
	OpenConn(ctx context.Context, c Conn) error
	// AddCapture stores raw bytes for a connection; kind is one of the Capture* constants.
	AddCapture(ctx context.Context, connID, kind, mediaType string, content []byte, meta any) (Capture, error)
	// ObserveConn appends a structured observation to a connection.
	ObserveConn(ctx context.Context, connID string, obs Observation) error
	// BindConn links a connection to the session whose request it carried.
	BindConn(ctx context.Context, connID, sid string) error
	// ObserveNonce records an observation that carried a page nonce (DNS label, TURN username,
	// probe URL). obs.At is the time the probe received it, on the server's clock; the zero value
	// means now. An open nonce (see NonceSession) takes observations while its probe window runs
	// (ProbeWindow). A nonce that a payload has used takes one that was received before that
	// moment and arrives within LateObservationGrace. One received after the window, while the
	// nonce is still open for the grace, answers ErrObservationLate; anything else answers
	// ErrNonceClosed, which ErrObservationLate wraps. A nonce or session past its budget answers
	// ErrNonceFull or ErrSessionFull, and counts the refusal. The observations enter the session's
	// bundle once the nonce is closed: by its payload, or by the server when the probe window
	// ends without one.
	ObserveNonce(ctx context.Context, nonce string, obs Observation) error
	// ObserveSession records an observation for a known session.
	ObserveSession(ctx context.Context, sid string, obs Observation) error
	// NonceSession resolves an open page nonce to the session it was issued to. A nonce is open
	// while it is issued, not expired, not yet used by a payload and not closed by the server; a
	// nonce found in a bundle is never open. Probes record nothing for a nonce that is not open.
	NonceSession(ctx context.Context, nonce string) (sid string, ok bool, err error)
	// ProbeNonce resolves a nonce that a probe may record for: open, and issued less than
	// ProbeWindow plus LateObservationGrace (10 minutes and 10 seconds) ago, so that observations
	// that probes received in the window and queued can still be recorded. ObserveNonce takes only
	// those received within ProbeWindow; for one received later it answers ErrObservationLate.
	// Probes admit nonces through it (W4's probe.Gate).
	ProbeNonce(ctx context.Context, nonce string) (sid string, ok bool, err error)
}

type connIDKey struct{}

// WithConnID returns a context carrying the id of the connection a request arrived on. The front
// server sets it for every HTTP request; probe modules that serve their own connections (QUIC)
// set it too.
func WithConnID(ctx context.Context, connID string) context.Context {
	return context.WithValue(ctx, connIDKey{}, connID)
}

// ConnIDFrom returns the connection id set by WithConnID.
func ConnIDFrom(ctx context.Context) (string, bool) {
	id, ok := ctx.Value(connIDKey{}).(string)
	return id, ok && id != ""
}
