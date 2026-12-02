package probe

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

var (
	key1 = bytes.Repeat([]byte{1}, 32)
	key2 = bytes.Repeat([]byte{2}, 32)
)

func TestTokenIsDeterministicAndWellFormed(t *testing.T) {
	k, err := NewKeyring(key1)
	if err != nil {
		t.Fatal(err)
	}
	a, b := k.Token("session-1"), k.Token("session-1")
	if a != b {
		t.Fatalf("token not deterministic: %q != %q", a, b)
	}
	if len(a) != TokenLen {
		t.Fatalf("len = %d, want %d", len(a), TokenLen)
	}
	if norm, ok := NormalizeToken(a); !ok || norm != a {
		t.Fatalf("NormalizeToken(%q) = %q, %v", a, norm, ok)
	}
	if k.Token("session-2") == a {
		t.Fatal("different sessions share a token")
	}
}

// The token format is part of the contract with the SDK and the bundle writer, so pin a vector.
func TestTokenVector(t *testing.T) {
	k, _ := NewKeyring(key1)
	// Cross-checked with an independent Python implementation (hmac, hashlib, base64).
	const want = "hqqrfwcjrhnjiv3ozodkszzs"
	if got := k.Token("0190f3a2-7c41-7c3e-9a51-3f0c2b8e4d17"); got != want {
		t.Fatalf("Token = %q, want %q", got, want)
	}
}

func TestTokenValidation(t *testing.T) {
	old, _ := NewKeyring(key1)
	rotated, _ := NewKeyring(key2, key1)
	other, _ := NewKeyring(key2)
	tok := old.Token("sid")

	if !old.Valid(tok) || !rotated.Valid(tok) {
		t.Fatal("token rejected by its own key")
	}
	if other.Valid(tok) {
		t.Fatal("token accepted by an unrelated key")
	}
	if !old.Valid(strings.ToUpper(tok)) {
		t.Fatal("0x20-randomised token rejected")
	}
	if !rotated.Matches(tok, "sid") || rotated.Matches(tok, "other-sid") {
		t.Fatal("Matches does not bind the token to its session")
	}
	if rotated.Token("sid") == tok {
		t.Fatal("rotated keyring should issue with its first key")
	}

	tampered := []byte(tok)
	if tampered[0] == 'a' {
		tampered[0] = 'b'
	} else {
		tampered[0] = 'a'
	}
	for _, bad := range []string{string(tampered), tok[:TokenLen-1], tok + "a", "", strings.Repeat("1", TokenLen)} {
		if old.Valid(bad) {
			t.Errorf("Valid(%q) = true", bad)
		}
	}
}

func TestKeyringRejectsShortKeys(t *testing.T) {
	if _, err := NewKeyring([]byte("short")); err == nil {
		t.Fatal("short key accepted")
	}
	if _, err := NewKeyring(); err == nil {
		t.Fatal("empty keyring accepted")
	}
}

func TestNewObservation(t *testing.T) {
	k, _ := NewKeyring(key1)
	tok := k.Token("sid")
	obs, err := NewObservation(strings.ToUpper(tok), SignalDNS, FileDNS, map[string]any{"kind": "query"})
	if err != nil {
		t.Fatal(err)
	}
	if obs.Token != tok || string(obs.Record) != `{"kind":"query"}` {
		t.Fatalf("unexpected observation %+v", obs)
	}
	if _, err := NewObservation("bad", SignalDNS, FileDNS, nil); err == nil {
		t.Fatal("malformed token accepted")
	}
	for _, file := range []string{"network/../x.jsonl", "client/x.jsonl", "network/x.json", "network/A.jsonl"} {
		if _, err := NewObservation("", SignalDNS, file, nil); err == nil {
			t.Errorf("file %q accepted", file)
		}
	}
}

func TestDirSinkLaysOutSessions(t *testing.T) {
	root := t.TempDir()
	sink := &DirSink{Root: root}
	k, _ := NewKeyring(key1)
	tok := k.Token("sid")
	ctx := context.Background()

	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			obs, _ := NewObservation(tok, SignalICE, FileSTUN, map[string]int{"i": i})
			if err := sink.Observe(ctx, obs); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	unattributed, _ := NewObservation("", SignalICE, FileSTUN, map[string]string{"kind": "stun"})
	if err := sink.Observe(ctx, unattributed); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(filepath.Join(root, tok, "network", "stun.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if lines := strings.Count(string(data), "\n"); lines != 50 {
		t.Fatalf("got %d lines, want 50", lines)
	}
	if _, err := os.Stat(filepath.Join(root, Unattributed, "network", "stun.jsonl")); err != nil {
		t.Fatal(err)
	}

	for _, bad := range []Observation{
		{Token: "../../etc", File: FileSTUN, Record: []byte(`{}`)},
		{Token: tok, File: "../escape.jsonl", Record: []byte(`{}`)},
		{Token: tok, File: FileSTUN, Record: []byte("{}\n{}")},
	} {
		if err := sink.Observe(ctx, bad); err == nil {
			t.Errorf("Observe(%+v) succeeded", bad)
		}
	}
}

func TestMemorySinkWaitFor(t *testing.T) {
	sink := NewMemorySink()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go func() {
		time.Sleep(10 * time.Millisecond)
		_ = sink.Observe(ctx, Observation{Token: "t", File: FileDNS, Record: []byte(`{}`)})
	}()
	if err := sink.WaitFor(ctx, func(o []Observation) bool { return len(o) == 1 }); err != nil {
		t.Fatal(err)
	}
	short, cancelShort := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancelShort()
	if err := sink.WaitFor(short, func(o []Observation) bool { return len(o) == 2 }); err == nil {
		t.Fatal("WaitFor returned without the predicate holding")
	}
	if got := len(sink.ByToken("t")); got != 1 {
		t.Fatalf("ByToken = %d observations", got)
	}
}

func TestMultiSink(t *testing.T) {
	a, b := NewMemorySink(), NewMemorySink()
	if err := MultiSink(a, b, Discard).Observe(context.Background(), Observation{Record: []byte(`{}`)}); err != nil {
		t.Fatal(err)
	}
	if len(a.All()) != 1 || len(b.All()) != 1 {
		t.Fatal("MultiSink did not fan out")
	}
}
