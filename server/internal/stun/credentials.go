package stun

import (
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // HMAC-SHA1 is mandated by the TURN REST credential format.
	"encoding/base64"
	"errors"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// Credentials returns TURN long-term credentials for a page in the TURN REST API format
// (draft-uberti-behave-turn-rest-00, also used by coturn's use-auth-secret):
//
//	username   = "<expiry unix seconds>:<page nonce>"
//	credential = base64(HMAC-SHA1(secret, username))
//
// The front server hands them to the SDK together with ICEServers; the probe recomputes the
// credential from the shared secret, so it needs no per-session state. Nonces that cannot travel
// in probes (probe.ValidNonce) are rejected.
func Credentials(secret []byte, nonce string, expires time.Time) (username, credential string, err error) {
	if !probe.ValidNonce(nonce) {
		return "", "", ErrUsername
	}
	username = strconv.FormatInt(expires.Unix(), 10) + ":" + nonce
	return username, password(secret, username), nil
}

func password(secret []byte, username string) string {
	h := hmac.New(sha1.New, secret)
	h.Write([]byte(username))
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

// ErrUsername is returned for usernames that are not "<expiry>:<page nonce>".
var ErrUsername = errors.New("stun: username is not <expiry>:<page nonce>")

// ParseUsername splits a TURN REST username into its expiry and page nonce.
func ParseUsername(username string) (expires time.Time, nonce string, err error) {
	ts, n, ok := strings.Cut(username, ":")
	if !ok {
		return time.Time{}, "", ErrUsername
	}
	secs, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || secs <= 0 {
		return time.Time{}, "", ErrUsername
	}
	if !probe.ValidNonce(n) {
		return time.Time{}, "", ErrUsername
	}
	return time.Unix(secs, 0), n, nil
}

// ICEServer is one entry of RTCConfiguration.iceServers as a collection plan carries it and the
// SDK passes it to RTCPeerConnection.
type ICEServer = contract.ICEServer

// ICEServers returns the iceServers configuration for a session. addrs are the probe addresses
// ("host:port"), typically one per instance plus an alternate port on the first instance. Every
// address gets a plain STUN URL and a TURN URL over UDP with the session's credentials, so that
// every instance records the session's mapped address. streams are TURN URLs over TCP or TLS
// (StreamURL), which get an entry of their own with the same credentials.
func ICEServers(addrs []string, username, credential string, streams ...string) []ICEServer {
	stunURLs := make([]string, 0, len(addrs))
	turnURLs := make([]string, 0, len(addrs))
	for _, addr := range addrs {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			host, port = addr, "3478"
		}
		hp := net.JoinHostPort(host, port)
		stunURLs = append(stunURLs, "stun:"+hp)
		turnURLs = append(turnURLs, "turn:"+hp+"?transport=udp")
	}
	out := []ICEServer{
		{URLs: stunURLs},
		{URLs: turnURLs, Username: username, Credential: credential},
	}
	if len(streams) > 0 {
		out = append(out, ICEServer{URLs: streams, Username: username, Credential: credential})
	}
	return out
}

// StreamURL is the TURN URL of a stream listener that browsers reach at hostport: over TCP, or
// over TLS ("turns:"), whose host has to be one that the certificate names.
func StreamURL(hostport string, overTLS bool) string {
	if overTLS {
		return "turns:" + hostport + "?transport=tcp"
	}
	return "turn:" + hostport + "?transport=tcp"
}
