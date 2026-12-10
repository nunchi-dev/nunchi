package probe

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base32"
	"strings"
)

// Channel names a probe channel. Each channel carries the page nonce with its own tag, so a value
// seen on one channel cannot be used on another: the resolver-probe name travels as plaintext DNS,
// which the visitor's resolver and anyone on its path can read, while the fetch of that name and
// the CSS probe path only travel inside HTTPS. STUN needs no tag: its TURN credential is already a
// MAC over the username that carries the nonce (stun.Credentials).
type Channel string

// Probe channels with tags.
const (
	// ChannelDNS tags the resolver-probe name.
	ChannelDNS Channel = "dns"
	// ChannelFetch tags the fetch of the resolver-probe name; the tag rides in the request's
	// query, so seeing the name in DNS is not enough to make the fetch.
	ChannelFetch Channel = "fetch"
	// ChannelCSS tags the CSS probe path.
	ChannelCSS Channel = "css"
)

// TagLen is the length of a channel tag: 16 lowercase base32 characters (80 bits).
const TagLen = 16

// MinKeyLen is the shortest channel key accepted.
const MinKeyLen = 16

var tagEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// ChannelKey derives the key for channel tags from the probe secret that also signs TURN
// credentials, so a deployment needs one secret for all probes.
func ChannelKey(secret []byte) []byte {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte("nunchi-probe channel key v1"))
	return m.Sum(nil)
}

// Tag returns the tag of nonce on channel ch: the first 80 bits of
// HMAC-SHA256(key, "nunchi-probe/<channel>/v1" 0x00 <nonce>) in lowercase base32.
func Tag(key []byte, ch Channel, nonce string) string {
	m := hmac.New(sha256.New, key)
	m.Write([]byte("nunchi-probe/" + string(ch) + "/v1\x00" + nonce))
	return strings.ToLower(tagEncoding.EncodeToString(m.Sum(nil)[:10]))
}

// CheckTag reports, in constant time, whether tag is the tag of nonce on channel ch.
func CheckTag(key []byte, ch Channel, nonce, tag string) bool {
	return len(tag) == TagLen && hmac.Equal([]byte(Tag(key, ch, nonce)), []byte(strings.ToLower(tag)))
}

// Token returns s + "-" + tag, the form a tagged value takes in a URL path or a DNS label.
func Token(s, tag string) string { return s + "-" + tag }

// SplitToken splits "<s>-<tag>" when its suffix has the shape of a tag; ok is false otherwise.
// Nonces contain no "-", so the split is unambiguous for "<nonce>-<tag>"; in a DNS label the
// nonce's own "_" became "-", which is why the tag is taken from the end.
func SplitToken(t string) (s, tag string, ok bool) {
	i := len(t) - TagLen - 1
	if i < 1 || t[i] != '-' {
		return "", "", false
	}
	for _, c := range t[i+1:] {
		if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') && (c < '2' || c > '7') {
			return "", "", false
		}
	}
	return t[:i], t[i+1:], true
}
