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
	// MissingBlobs lists the blobs that payloads declare with encoding "upload" and that the bundle
	// does not hold, sorted by SHA256. A declared upload that is neither a file nor listed here is
	// a problem that verification reports: the bundle was altered or written wrongly. A blob
	// reference that its payload does not declare is a gap of that record.
	MissingBlobs []MissingBlob `json:"missingBlobs,omitempty"`
	MerkleRoot   string        `json:"merkleRoot"`
	Signature    *Signature    `json:"signature,omitempty"`
}

// MissingBlob is a declared upload that the bundle does not hold: Bytes and MediaType are its
// first declaration's. Reason is MissingNotReceived or MissingRejected.
type MissingBlob struct {
	SHA256    string `json:"sha256"`
	Bytes     int64  `json:"bytes"`
	MediaType string `json:"mediaType"`
	Reason    string `json:"reason"`
}

// Reasons of a MissingBlob.
const (
	// MissingNotReceived is a blob whose upload never arrived while the server took it.
	MissingNotReceived = "not-received"
	// MissingRejected is a blob whose upload the server refused (size, digest or too large), and
	// that no later upload brought.
	MissingRejected = "rejected"
)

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
