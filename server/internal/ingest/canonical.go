package ingest

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

// EnvDigest is the lowercase hex SHA-256 of the canonical JSON of an environment summary
// (docs/specs/dedup.md), as the SDK's stableStringify writes it. env is the raw JSON object.
func EnvDigest(env json.RawMessage) (string, error) {
	canon, err := canonjson.Canonicalize(env)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(canon)
	return hex.EncodeToString(sum[:]), nil
}
