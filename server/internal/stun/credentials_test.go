package stun

import (
	"encoding/json"
	"testing"
	"time"
)

const testNonce = "n_0190f3a27c417c3e9a513f0c2b8e4d17"

func TestCredentialsVector(t *testing.T) {
	// Cross-checked with Python: base64(hmac.new(secret, username, sha1).digest()).
	user, cred, err := Credentials([]byte("lab-turn-secret-0123456789abcdef"), testNonce, time.Unix(1767225600, 0))
	if err != nil || user != "1767225600:"+testNonce {
		t.Fatalf("username = %q", user)
	}
	if cred != "NeGkgk1XW28TRn32g6d3LaW31Mg=" {
		t.Fatalf("credential = %q", cred)
	}
}

func TestParseUsername(t *testing.T) {
	exp, nonce, err := ParseUsername("1767225600:" + testNonce)
	if err != nil || nonce != testNonce || !exp.Equal(time.Unix(1767225600, 0)) {
		t.Fatalf("ParseUsername = %v, %q, %v", exp, nonce, err)
	}
	for _, bad := range []string{"", testNonce, "x:" + testNonce, "-5:" + testNonce, "1767225600:N_UPPER", "1767225600:a__b", "1767225600"} {
		if _, _, err := ParseUsername(bad); err == nil {
			t.Errorf("ParseUsername(%q) succeeded", bad)
		}
	}
}

func TestCredentialsRejectBadNonces(t *testing.T) {
	if _, _, err := Credentials([]byte("s"), "bad nonce", time.Now()); err == nil {
		t.Fatal("credentials for an unusable nonce")
	}
}

func TestICEServers(t *testing.T) {
	got, err := json.Marshal(ICEServers([]string{"stun-a.probe.test:3478", "10.0.0.2:3479", "stun-b.probe.test"}, "u", "c"))
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"urls":["stun:stun-a.probe.test:3478","stun:10.0.0.2:3479","stun:stun-b.probe.test:3478"]},` +
		`{"urls":["turn:stun-a.probe.test:3478?transport=udp","turn:10.0.0.2:3479?transport=udp","turn:stun-b.probe.test:3478?transport=udp"],"username":"u","credential":"c"}]`
	if string(got) != want {
		t.Fatalf("ICEServers =\n%s\nwant\n%s", got, want)
	}
}

// TURN over TCP and TLS gets an entry of its own, with the same credentials.
func TestICEServersWithStreams(t *testing.T) {
	got, err := json.Marshal(ICEServers([]string{"10.0.0.2:3478"}, "u", "c",
		StreamURL("10.0.0.2:3478", false), StreamURL("turn.probe.test:5349", true)))
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"urls":["stun:10.0.0.2:3478"]},{"urls":["turn:10.0.0.2:3478?transport=udp"],"username":"u","credential":"c"},` +
		`{"urls":["turn:10.0.0.2:3478?transport=tcp","turns:turn.probe.test:5349?transport=tcp"],"username":"u","credential":"c"}]`
	if string(got) != want {
		t.Fatalf("ICEServers =\n%s\nwant\n%s", got, want)
	}
}
