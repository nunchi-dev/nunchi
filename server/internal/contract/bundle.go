package contract

import "encoding/json"

// BundleManifest is manifest.json at the root of an evidence bundle
// (schemas/evidence-bundle.schema.json, docs/specs/evidence-bundle.md).
type BundleManifest struct {
	BundleVersion   int               `json:"bundleVersion"`
	SessionID       string            `json:"sessionId"`
	CreatedAt       string            `json:"createdAt"`
	ConsentLevel    string            `json:"consentLevel"`
	Origin          string            `json:"origin,omitempty"`
	SDK             Build             `json:"sdk"`
	Server          Build             `json:"server"`
	RegistryVersion string            `json:"registryVersion"`
	Algorithms      map[string]string `json:"algorithms,omitempty"`
	Collectors      []CollectorRef    `json:"collectors"`
	Env             json.RawMessage   `json:"env,omitempty"`
	Files           []FileEntry       `json:"files"`
	MerkleRoot      string            `json:"merkleRoot"`
	Signature       *Signature        `json:"signature,omitempty"`
}

// CollectorRef pins the collector version that produced a raw record.
type CollectorRef struct {
	ID      string `json:"id"`
	Version int    `json:"version"`
}

// FileEntry describes one file of the bundle.
type FileEntry struct {
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
	MediaType string `json:"mediaType"`
	Bytes     int64  `json:"bytes"`
	Role      string `json:"role"`
}

// Signature is an optional Ed25519 signature over the Merkle root.
type Signature struct {
	Alg   string `json:"alg"`
	KeyID string `json:"keyId"`
	Value string `json:"value"`
}
