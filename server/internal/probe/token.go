package probe

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base32"
	"errors"
	"strings"
)

// Token layout: base32(id || tag), lowercase, no padding.
//
//	id  = HMAC-SHA256(key, "nunchi/probe-token/v1/id\x00"  || sid)[:10]
//	tag = HMAC-SHA256(key, "nunchi/probe-token/v1/tag\x00" || id)[:5]
//
// The id is a one-way function of the session id, so a token seen in a resolver log or a TURN
// username does not reveal the session cookie. The tag lets every probe server reject tokens it
// did not issue without knowing the session id.
const (
	idLen  = 10
	tagLen = 5

	// TokenLen is the length of a probe token in characters.
	TokenLen = (idLen + tagLen) * 8 / 5

	// MinKeyLen is the minimum length of a token key in bytes.
	MinKeyLen = 32

	idLabel  = "nunchi/probe-token/v1/id\x00"
	tagLabel = "nunchi/probe-token/v1/tag\x00"
)

var tokenEncoding = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// ErrShortKey is returned for token keys shorter than MinKeyLen.
var ErrShortKey = errors.New("probe: token key shorter than 32 bytes")

// Keyring issues probe tokens with its first key and accepts tokens issued with any of its keys,
// so keys can be rotated without invalidating tokens that are still in flight.
type Keyring struct {
	keys [][]byte
}

// NewKeyring returns a keyring. The first key issues tokens; every key verifies them.
func NewKeyring(keys ...[]byte) (*Keyring, error) {
	if len(keys) == 0 {
		return nil, errors.New("probe: keyring needs at least one key")
	}
	k := &Keyring{keys: make([][]byte, len(keys))}
	for i, key := range keys {
		if len(key) < MinKeyLen {
			return nil, ErrShortKey
		}
		k.keys[i] = append([]byte(nil), key...)
	}
	return k, nil
}

// Token returns the probe token of a session. It is deterministic: the same session id always
// yields the same token for a given key.
func (k *Keyring) Token(sid string) string {
	key := k.keys[0]
	id := mac(key, idLabel, []byte(sid))[:idLen]
	buf := make([]byte, 0, idLen+tagLen)
	buf = append(buf, id...)
	buf = append(buf, mac(key, tagLabel, id)[:tagLen]...)
	return tokenEncoding.EncodeToString(buf)
}

// Valid reports whether token was issued with one of the keyring's keys. It accepts any letter
// case, because DNS resolvers may randomise the case of query names (0x20 encoding).
func (k *Keyring) Valid(token string) bool {
	raw, ok := decodeToken(token)
	if !ok {
		return false
	}
	id, tag := raw[:idLen], raw[idLen:]
	for _, key := range k.keys {
		if hmac.Equal(tag, mac(key, tagLabel, id)[:tagLen]) {
			return true
		}
	}
	return false
}

// Matches reports whether token belongs to the session sid under one of the keyring's keys.
func (k *Keyring) Matches(token, sid string) bool {
	raw, ok := decodeToken(token)
	if !ok {
		return false
	}
	for _, key := range k.keys {
		if hmac.Equal(raw[:idLen], mac(key, idLabel, []byte(sid))[:idLen]) &&
			hmac.Equal(raw[idLen:], mac(key, tagLabel, raw[:idLen])[:tagLen]) {
			return true
		}
	}
	return false
}

// NormalizeToken returns token in canonical (lowercase) form and whether it is well formed. It
// does not check the tag; use Keyring.Valid for that.
func NormalizeToken(token string) (string, bool) {
	if len(token) != TokenLen {
		return "", false
	}
	lower := strings.ToLower(token)
	for i := 0; i < len(lower); i++ {
		c := lower[i]
		if (c < 'a' || c > 'z') && (c < '2' || c > '7') {
			return "", false
		}
	}
	return lower, true
}

func decodeToken(token string) ([]byte, bool) {
	norm, ok := NormalizeToken(token)
	if !ok {
		return nil, false
	}
	raw, err := tokenEncoding.DecodeString(norm)
	if err != nil || len(raw) != idLen+tagLen {
		return nil, false
	}
	return raw, true
}

func mac(key []byte, label string, data []byte) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(label))
	h.Write(data)
	return h.Sum(nil)
}
