package stun

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"sync"
	"time"

	pionstun "github.com/pion/stun/v3"
)

// nonceLifetime is how long a TURN NONCE the probe hands out stays valid: the lifetime of the
// TURN credentials (Credentials), ample for a page's ICE gathering.
const nonceLifetime = 10 * time.Minute

// nonceBinder ties the TURN NONCE values clients get to the address they were sent to.
//
// pion's TURN server hands every client the same NONCE within a minute and accepts it from any
// address for an hour, so an authenticated Allocate seen on the wire could be replayed from
// another address, which then counted as the page's (it was attributed the page's later Binding
// requests and showed as a second mapped address). The binder replaces the NONCE of pion's 401
// and 438 answers with a cookie of its own: an expiry and an HMAC over it, the probe address and
// the client address (RFC 8489 leaves the NONCE to the server; section 9.2 suggests binding it
// to the client address). A request whose NONCE is not a live cookie for its sender's address
// goes to pion as it is and is not recorded: pion does not know the value, so it answers 438
// Stale Nonce with a new NONCE, which becomes a cookie for the sender. A request with a live
// cookie for its sender goes to pion with pion's NONCE in its place, re-signed when its
// MESSAGE-INTEGRITY verifies with the credentials of its USERNAME, so that pion authenticates
// it as usual; one that does not verify goes with its integrity unchanged, which pion rejects.
type nonceBinder struct {
	key  []byte
	now  func() time.Time
	auth func(username, realm string) (key []byte, ok bool) // the long-term key, as turn.AuthHandler

	mu   sync.Mutex
	pion string // the latest NONCE pion issued: pion accepts it for an hour
}

func newNonceBinder(now func() time.Time, auth func(username, realm string) ([]byte, bool)) *nonceBinder {
	key := make([]byte, 32)
	_, _ = rand.Read(key) // never fails (crypto/rand)
	return &nonceBinder{key: key, now: now, auth: auth}
}

// cookieLen is the length of the raw cookie: a 4-byte expiry (Unix seconds) and 12 bytes of HMAC.
// In hex it is 32 characters, longer than pion's NONCE, so a request re-signed with pion's NONCE
// never grows.
const cookieLen = 16

// cookie returns the NONCE for client at the probe address server, valid until expires.
func (b *nonceBinder) cookie(server, client string, expires uint32) string {
	raw := binary.BigEndian.AppendUint32(make([]byte, 0, cookieLen), expires)
	m := hmac.New(sha256.New, b.key)
	m.Write([]byte("nunchi-turn-nonce/v1\x00" + server + "\x00" + client + "\x00"))
	m.Write(raw)
	return hex.EncodeToString(m.Sum(raw)[:cookieLen])
}

// valid reports whether nonce is a live cookie for client at server.
func (b *nonceBinder) valid(nonce, server, client string) bool {
	raw, err := hex.DecodeString(nonce)
	if err != nil || len(raw) != cookieLen {
		return false
	}
	expires := binary.BigEndian.Uint32(raw)
	if int64(expires) <= b.now().Unix() {
		return false
	}
	return hmac.Equal([]byte(nonce), []byte(b.cookie(server, client, expires)))
}

// outbound returns the message to send in place of msg, a datagram pion sends to client from
// server: a 401 or 438 answer gets a cookie for client as its NONCE. ok is false when msg goes out
// unchanged.
func (b *nonceBinder) outbound(msg []byte, server, client string) (out []byte, ok bool) {
	m, ok := parseMessage(msg)
	if !ok || m.Type.Class != pionstun.ClassErrorResponse || m.Contains(pionstun.AttrMessageIntegrity) {
		return nil, false
	}
	var nonce pionstun.Nonce
	if nonce.GetFrom(m) != nil {
		return nil, false
	}
	b.mu.Lock()
	b.pion = nonce.String()
	b.mu.Unlock()
	expires := uint32(b.now().Add(nonceLifetime).Unix()) //nolint:gosec // Unix seconds fit until 2106
	out, err := rebuild(m, b.cookie(server, client, expires), nil)
	if err != nil {
		return nil, false
	}
	return out, true
}

// inbound returns what pion gets in place of msg, a datagram client sent to server, and whether
// the request is recorded: only a request without MESSAGE-INTEGRITY, or one whose NONCE is a live
// cookie for client (see nonceBinder).
func (b *nonceBinder) inbound(msg []byte, server, client string) (out []byte, record bool) {
	m, ok := parseMessage(msg)
	if !ok || !m.Contains(pionstun.AttrMessageIntegrity) {
		return msg, true
	}
	var nonce pionstun.Nonce
	if nonce.GetFrom(m) != nil || !b.valid(nonce.String(), server, client) {
		return msg, false
	}
	b.mu.Lock()
	pion := b.pion
	b.mu.Unlock()
	var key []byte
	var user pionstun.Username
	var realm pionstun.Realm
	if user.GetFrom(m) == nil && realm.GetFrom(m) == nil {
		if k, ok := b.auth(user.String(), realm.String()); ok && pionstun.MessageIntegrity(k).Check(m) == nil {
			key = k
		}
	}
	out, err := rebuild(m, pion, key)
	if err != nil || len(out) > len(msg) {
		return msg, false
	}
	return out, true
}

// parseMessage parses a STUN message; ok is false for anything else (ChannelData, garbage).
func parseMessage(b []byte) (*pionstun.Message, bool) {
	if !pionstun.IsMessage(b) {
		return nil, false
	}
	m := &pionstun.Message{Raw: append([]byte(nil), b...)}
	if m.Decode() != nil {
		return nil, false
	}
	return m, true
}

// rebuild returns m with nonce as the value of its NONCE. With a key it ends the message with a
// MESSAGE-INTEGRITY computed with that key, dropping m's own and the attributes after it, which it
// did not cover; without one it keeps every attribute. A FINGERPRINT is computed again when m had
// one.
func rebuild(m *pionstun.Message, nonce string, key []byte) ([]byte, error) {
	out := &pionstun.Message{Type: m.Type, TransactionID: m.TransactionID}
	out.WriteHeader()
	for _, a := range m.Attributes {
		if a.Type == pionstun.AttrFingerprint || (key != nil && a.Type == pionstun.AttrMessageIntegrity) {
			break
		}
		v := a.Value
		if a.Type == pionstun.AttrNonce {
			v = []byte(nonce)
		}
		out.Add(a.Type, v)
	}
	if key != nil {
		if err := pionstun.MessageIntegrity(key).AddTo(out); err != nil {
			return nil, err
		}
	}
	if m.Contains(pionstun.AttrFingerprint) {
		if err := pionstun.Fingerprint.AddTo(out); err != nil {
			return nil, err
		}
	}
	return out.Raw, nil
}
