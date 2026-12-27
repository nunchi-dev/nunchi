package contract

import "encoding/json"

// CollectPayload is what the SDK posts to the ingest endpoint
// (schemas/collect-payload.schema.json). PayloadID is the idempotency key: retries and duplicate
// sends carry the same value and ingest stores each (SID, PayloadID) once (docs/specs/dedup.md).
type CollectPayload struct {
	PayloadVersion     int            `json:"payloadVersion"`
	SID                string         `json:"sid"`
	Nonce              string         `json:"nonce"`
	PayloadID          string         `json:"payloadId"`
	Attempt            int            `json:"attempt,omitempty"`
	Mode               string         `json:"mode"`
	PlanID             string         `json:"planId,omitempty"`
	EnvDigest          string         `json:"envDigest"`
	SDK                Build          `json:"sdk"`
	RegistryVersion    string         `json:"registryVersion"`
	ConsentLevel       string         `json:"consentLevel,omitempty"`
	GrantedPermissions []string       `json:"grantedPermissions,omitempty"`
	StartedAt          string         `json:"startedAt"`
	FinishedAt         string         `json:"finishedAt,omitempty"`
	Page               *Page          `json:"page,omitempty"`
	Signals            []SignalResult `json:"signals"`
	Skipped            []Skipped      `json:"skipped,omitempty"`
	Blobs              []Blob         `json:"blobs,omitempty"`
	Probes             *PayloadProbes `json:"probes,omitempty"`
}

// PayloadProbes tells what became of the probes of the plan, when the payload has something to
// tell about them.
type PayloadProbes struct {
	// CSSCutOff is the catalog version of the CSS probes whose loads the SDK cut off when its time
	// limit took them off the page (issue #83); zero when it cut none. Ingest records it as a
	// cutoff load of that version under the payload's nonce.
	CSSCutOff int `json:"cssCutOff,omitempty"`
}

// Build identifies an SDK or server build.
type Build struct {
	Version   string `json:"version"`
	BuildHash string `json:"buildHash"`
}

// Page is the page the SDK ran on.
type Page struct {
	Origin string `json:"origin,omitempty"`
	Path   string `json:"path,omitempty"`
}

// SignalResult is one collector's outcome. Raw holds the values exactly as observed;
// RawRuns is present only when repeated runs disagreed.
type SignalResult struct {
	ID               string            `json:"id"`
	V                int               `json:"v"`
	Ctx              string            `json:"ctx"`
	OK               bool              `json:"ok"`
	Err              *SignalError      `json:"err"`
	Ms               float64           `json:"ms"`
	TimedOut         bool              `json:"timedOut,omitempty"`
	Raw              json.RawMessage   `json:"raw,omitempty"`
	RawRuns          []json.RawMessage `json:"rawRuns,omitempty"`
	Runs             int               `json:"runs,omitempty"`
	StableAcrossRuns *bool             `json:"stableAcrossRuns,omitempty"`
	BlobRefs         []string          `json:"blobRefs,omitempty"`
}

// SignalError is the error name and message exactly as thrown.
type SignalError struct {
	Name    string `json:"name"`
	Message string `json:"message"`
}

// Skipped records a collector the SDK did not run and why. Ctx names the execution context that
// skipped it; empty means window.
type Skipped struct {
	ID     string `json:"id"`
	Ctx    string `json:"ctx,omitempty"`
	Reason string `json:"reason"`
}

// CollectAnswer is ingest's answer to an accepted payload (docs/specs/collect-payload.md, "Answer").
// Status is "stored" or "duplicate". Segment is the payload's 1-based position in the session's
// evidence bundle (stored only).
//
// Nonce is the nonce for the page's next payload. A stored answer carries it. A duplicate answer
// carries the same nonce only when the request came with the session cookie of the payload's
// session and must leave it empty otherwise: bundles hold the sid, payloadId and used nonce of
// every payload, so a resend of a stored payload must never yield an unused nonce.
type CollectAnswer struct {
	Status    string `json:"status"`
	PayloadID string `json:"payloadId"`
	Segment   int    `json:"segment,omitempty"`
	Nonce     string `json:"nonce,omitempty"`
}

// Blob is a binary artifact (canvas PNG, audio PCM, ...) referenced by SignalResult.BlobRefs.
type Blob struct {
	Ref       string `json:"ref"`
	MediaType string `json:"mediaType"`
	SHA256    string `json:"sha256"`
	Bytes     int64  `json:"bytes"`
	Encoding  string `json:"encoding"`
	Data      string `json:"data,omitempty"`
}
