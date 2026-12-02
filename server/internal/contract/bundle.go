package contract

import "encoding/json"

// BundleManifest is manifest.json at the root of an evidence bundle
// (schemas/evidence-bundle.schema.json, docs/specs/evidence-bundle.md). Segments lists the
// payloads ingested into the bundle, one entry per payload ID (docs/specs/dedup.md).
type BundleManifest struct {
	BundleVersion      int               `json:"bundleVersion"`
	SessionID          string            `json:"sessionId"`
	CreatedAt          string            `json:"createdAt"`
	ConsentLevel       string            `json:"consentLevel"`
	Origin             string            `json:"origin,omitempty"`
	SDK                Build             `json:"sdk"`
	Server             Build             `json:"server"`
	RegistryVersion    string            `json:"registryVersion"`
	Algorithms         map[string]string `json:"algorithms,omitempty"`
	Collectors         []CollectorRef    `json:"collectors"`
	Env                json.RawMessage   `json:"env,omitempty"`
	Segments           []Segment         `json:"segments,omitempty"`
	RetainUntil        string            `json:"retainUntil,omitempty"`
	GrantedPermissions []string          `json:"grantedPermissions,omitempty"`
	Files              []FileEntry       `json:"files"`
	MerkleRoot         string            `json:"merkleRoot"`
	Signature          *Signature        `json:"signature,omitempty"`
}

// CollectorRef pins the collector version that produced a raw record.
type CollectorRef struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
}

// Segment is one ingested payload that contributed to the bundle.
type Segment struct {
	PayloadID  string `json:"payloadId"`
	Mode       string `json:"mode"`
	PlanID     string `json:"planId,omitempty"`
	ReceivedAt string `json:"receivedAt"`
	Attempt    int    `json:"attempt,omitempty"`
}

// FileEntry describes one file of the bundle. Occurrences counts identical observations in the
// session (for example the same ClientHello on several connections); the content is stored once.
type FileEntry struct {
	Path        string `json:"path"`
	SHA256      string `json:"sha256"`
	MediaType   string `json:"mediaType"`
	Bytes       int64  `json:"bytes"`
	Role        string `json:"role"`
	Occurrences int    `json:"occurrences,omitempty"`
}

// Signature is an optional Ed25519 signature over the Merkle root.
type Signature struct {
	Alg   string `json:"alg"`
	KeyID string `json:"keyId"`
	Value string `json:"value"`
}
