package store

import (
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// ConnRecord is a connection with everything recorded for it.
type ConnRecord struct {
	Conn
	Captures     []Capture     `json:"captures"`
	Observations []Observation `json:"observations"`
	// Sessions lists the sessions the connection served, at most MaxConnSessions of them;
	// SessionsOmitted is true when it served more.
	Sessions        []string `json:"sessions"`
	SessionsOmitted bool     `json:"sessionsOmitted,omitempty"`
	// Dropped counts the captures and observations that the connection's budgets refused, and
	// DroppedObservations the observations among them by kind.
	Dropped             int64            `json:"dropped,omitempty"`
	DroppedObservations map[string]int64 `json:"droppedObservations,omitempty"`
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
	// Payload is the digest of client/payloads/<payloadId>.json: the whole payload in canonical
	// JSON without the data of inline blobs.
	Payload string `json:"payload"`
	// Signals is the digest of the payload's signal results, one canonical JSON line each.
	Signals     string `json:"signals"`
	SignalCount int    `json:"signalCount"`
	// Bytes is the payload's body size as the session limit counts it: the larger of its
	// decompressed size and the size of its canonical form.
	Bytes int64     `json:"bytes,omitempty"`
	Blobs []BlobRef `json:"blobs,omitempty"`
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
