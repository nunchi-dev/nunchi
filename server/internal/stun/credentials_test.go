package stun

import (
	"encoding/json"
	"testing"
	"time"
)

const testToken = "hqqrfwcjrhnjiv3ozodkszzs"

func TestCredentialsVector(t *testing.T) {
	// Cross-checked with Python: base64(hmac.new(secret, username, sha1).digest()).
	user, cred := Credentials([]byte("lab-turn-secret-0123456789abcdef"), testToken, time.Unix(1767225600, 0))
	if user != "1767225600:"+testToken {
		t.Fatalf("username = %q", user)
	}
	if cred != "BZvjpNyfIYyk6JBKtFdaljaQjzk=" {
		t.Fatalf("credential = %q", cred)
	}
}

func TestParseUsername(t *testing.T) {
	exp, tok, err := ParseUsername("1767225600:HQQRFWCJRHNJIV3OZODKSZZS")
	if err != nil || tok != testToken || !exp.Equal(time.Unix(1767225600, 0)) {
		t.Fatalf("ParseUsername = %v, %q, %v", exp, tok, err)
	}
	for _, bad := range []string{"", testToken, "x:" + testToken, "-5:" + testToken, "1767225600:short", "1767225600"} {
		if _, _, err := ParseUsername(bad); err == nil {
			t.Errorf("ParseUsername(%q) succeeded", bad)
		}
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
