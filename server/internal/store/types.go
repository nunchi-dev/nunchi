package store

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// Capture kinds recorded per connection. Each becomes a file under network/ in the session's
// evidence bundle (docs/specs/evidence-bundle.md).
const (
	CaptureSYN            = "syn"             // raw IP packet of the TCP SYN, kept in network/syn.pcapng
	CaptureTLSClientHello = "tls-clienthello" // ClientHello handshake message, records reassembled
	CaptureHTTP2Preface   = "h2-preface"      // HTTP/2 client preface and initial frames
	CaptureHTTP1Request   = "h1-request"      // raw HTTP/1.1 request head
	CaptureQUICInitial    = "quic-initial"    // QUIC Initial CRYPTO data and transport parameters (W4)
)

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
}

// ConnRecord is a connection with everything recorded for it.
type ConnRecord struct {
	Conn
	Captures     []Capture     `json:"captures"`
	Observations []Observation `json:"observations"`
	Sessions     []string      `json:"sessions"`
}

// Session is a server-issued session (the nunchi_sid cookie).
type Session struct {
	SID       string    `json:"sid"`
	CreatedAt time.Time `json:"createdAt"`
}

// BlobRef maps a payload blob reference to its content.
type BlobRef struct {
	Ref       string `json:"ref"`
	SHA256    string `json:"sha256"`
	MediaType string `json:"mediaType"`
	Bytes     int64  `json:"bytes"`
	Encoding  string `json:"encoding"`
}

// Segment is one accepted payload of a session (manifest.segments, dedup layer 3 and 4).
type Segment struct {
	PayloadID  string    `json:"payloadId"`
	Mode       string    `json:"mode"`
	PlanID     string    `json:"planId,omitempty"`
	ReceivedAt time.Time `json:"receivedAt"`
	Attempt    int       `json:"attempt,omitempty"`
	Nonce      string    `json:"nonce"`
	ConnID     string    `json:"connId,omitempty"`
	// Envelope is the digest of the payload without its signals and without inline blob data.
	Envelope string `json:"envelope"`
	// Signals is the digest of the payload's signal results, one JSON line each.
	Signals     string    `json:"signals"`
	SignalCount int       `json:"signalCount"`
	Blobs       []BlobRef `json:"blobs,omitempty"`
	// Envelope fields the bundle manifest needs without decoding the envelope.
	Collectors         []contract.CollectorRef `json:"collectors,omitempty"`
	ConsentLevel       string                  `json:"consentLevel,omitempty"`
	SDK                contract.Build          `json:"sdk"`
	RegistryVersion    string                  `json:"registryVersion"`
	GrantedPermissions []string                `json:"grantedPermissions,omitempty"`
}

// PlanRecord is an issued collection plan.
type PlanRecord struct {
	PlanID     string    `json:"planId"`
	SID        string    `json:"sid"`
	BrowserKey string    `json:"browserKey"`
	Mode       string    `json:"mode"`
	Reason     string    `json:"reason"`
	Collect    []string  `json:"collect"`
	EnvDigest  string    `json:"envDigest"`
	IssuedAt   time.Time `json:"issuedAt"`
}

// SignalState records when a browser last delivered a signal (dedup layer 1).
type SignalState struct {
	CollectedAt time.Time `json:"collectedAt"`
	Version     int       `json:"version"`
	SID         string    `json:"sid"`
	// Outcome is "ok", "error" or "skipped:<reason>".
	Outcome string `json:"outcome"`
}

// BrowserState is the per-browser collection state that plans are computed from.
type BrowserState struct {
	Key          string                 `json:"key"`
	EnvDigest    string                 `json:"envDigest"`
	ConsentLevel string                 `json:"consentLevel"`
	UpdatedAt    time.Time              `json:"updatedAt"`
	Signals      map[string]SignalState `json:"signals"`
}

// NewID returns prefix + "_" + 32 random lowercase hex characters (128 bits).
func NewID(prefix string) string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("store: crypto/rand failed: " + err.Error())
	}
	return prefix + "_" + hex.EncodeToString(b[:])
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
	// probe URL). It joins the nonce's session whenever that becomes known.
	ObserveNonce(ctx context.Context, nonce string, obs Observation) error
	// ObserveSession records an observation for a known session.
	ObserveSession(ctx context.Context, sid string, obs Observation) error
	// NonceSession resolves a page nonce to the session it was issued to.
	NonceSession(ctx context.Context, nonce string) (sid string, ok bool, err error)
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
