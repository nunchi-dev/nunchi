package probe

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Recorder implementations must stay assignable to the store interface.
var (
	_ store.Recorder = (*MemoryRecorder)(nil)
	_ store.Recorder = (*DirRecorder)(nil)
)

func TestNonceLabels(t *testing.T) {
	nonce := store.NewID("n")
	if !ValidNonce(nonce) {
		t.Fatalf("store nonce %q rejected", nonce)
	}
	label, ok := Label(nonce)
	if !ok || strings.Contains(label, "_") || len(label) > 63 {
		t.Fatalf("Label(%q) = %q, %v", nonce, label, ok)
	}
	if back, ok := NonceFromLabel(strings.ToUpper(label)); !ok || back != nonce {
		t.Fatalf("NonceFromLabel = %q, %v", back, ok)
	}
	for _, bad := range []string{"", "_a", "a_", "a__b", "A_b", "a-b", "a.b", strings.Repeat("a", 64), "n_ü"} {
		if ValidNonce(bad) {
			t.Errorf("ValidNonce(%q) = true", bad)
		}
		if _, ok := Label(bad); ok {
			t.Errorf("Label(%q) succeeded", bad)
		}
	}
	for _, bad := range []string{"", "-a", "a--b", "a_b", "x.y"} {
		if _, ok := NonceFromLabel(bad); ok {
			t.Errorf("NonceFromLabel(%q) succeeded", bad)
		}
	}
}

func TestObserveAndData(t *testing.T) {
	at := time.Date(2026, 12, 2, 10, 0, 0, 0, time.UTC)
	obs, err := Observe(KindDNS, SignalDNS, at, "c_1", "n_1", map[string]string{"type": "query"})
	if err != nil {
		t.Fatal(err)
	}
	line, _ := json.Marshal(obs)
	if got := string(Data(line)); got != `{"type":"query"}` {
		t.Fatalf("Data(observation line) = %s", got)
	}
	if got := string(Data([]byte(`{"type":"bare"}`))); got != `{"type":"bare"}` {
		t.Fatalf("Data(bare) = %s", got)
	}
}

func TestMemoryRecorder(t *testing.T) {
	m := NewMemoryRecorder()
	ctx := context.Background()
	m.AddNonce("n_1", "sid")
	_ = m.ObserveNonce(ctx, "n_1", store.Observation{Kind: KindDNS})
	_ = m.ObserveNonce(ctx, "n_other", store.Observation{Kind: KindDNS})
	_ = m.ObserveSession(ctx, "sid", store.Observation{Kind: KindCSSProbes})
	_ = m.OpenConn(ctx, store.Conn{ID: "c_1", Transport: "quic"})
	c, err := m.AddCapture(ctx, "c_1", store.CaptureQUICInitial, "application/octet-stream", []byte{1, 2}, map[string]int{"v": 1})
	if err != nil || c.Bytes != 2 || string(c.Meta) != `{"v":1}` || len(c.SHA256) != 64 {
		t.Fatalf("capture %+v %v", c, err)
	}
	_ = m.BindConn(ctx, "c_1", "sid")
	if sid, ok, _ := m.NonceSession(ctx, "n_1"); !ok || sid != "sid" {
		t.Fatal("NonceSession")
	}
	if got := len(m.Session("sid")); got != 2 {
		t.Fatalf("Session = %d observations", got)
	}
	conns := m.Conns()
	if len(conns) != 1 || len(conns[0].Captures) != 1 || conns[0].Sessions[0] != "sid" {
		t.Fatalf("conns %+v", conns)
	}

	wctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	go func() {
		time.Sleep(10 * time.Millisecond)
		_ = m.ObserveNonce(ctx, "n_1", store.Observation{Kind: KindSTUN})
	}()
	if err := m.WaitFor(wctx, func() bool { return len(m.ByNonce("n_1")) == 2 }); err != nil {
		t.Fatal(err)
	}
}

func TestDirRecorder(t *testing.T) {
	d := &DirRecorder{Root: t.TempDir()}
	ctx := context.Background()
	nonce, err := d.IssueNonce("lab-session-1")
	if err != nil {
		t.Fatal(err)
	}
	if sid, ok, _ := d.NonceSession(ctx, nonce); !ok || sid != "lab-session-1" {
		t.Fatalf("NonceSession = %q %v", sid, ok)
	}
	var wg sync.WaitGroup
	for i := range 40 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			obs, _ := Observe(KindSTUN, SignalICE, time.Now(), "", nonce, map[string]int{"i": i})
			if err := d.ObserveNonce(ctx, nonce, obs); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	b, err := os.ReadFile(filepath.Join(d.SessionDir("lab-session-1"), "network", "stun.jsonl"))
	if err != nil || strings.Count(string(b), "\n") != 40 {
		t.Fatalf("session file: %v, %d lines", err, strings.Count(string(b), "\n"))
	}
	if err := d.ObserveNonce(ctx, "n_unknown", store.Observation{Kind: KindDNS}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(d.Root, "pending", "n_unknown", "network", "dns.jsonl")); err != nil {
		t.Fatal(err)
	}
	if err := d.OpenConn(ctx, store.Conn{ID: "c_1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := d.AddCapture(ctx, "c_1", store.CaptureQUICInitial, "application/octet-stream", []byte("hello"), nil); err != nil {
		t.Fatal(err)
	}
	_ = d.BindConn(ctx, "c_1", "lab-session-1")
	_ = d.BindConn(ctx, "c_1", "lab-session-1")
	if conns := d.SessionConns("lab-session-1"); len(conns) != 1 || conns[0] != "c_1" {
		t.Fatalf("SessionConns = %v", conns)
	}
	for _, bad := range []func() error{
		func() error { return d.ObserveSession(ctx, "../escape", store.Observation{Kind: KindDNS}) },
		func() error { return d.ObserveSession(ctx, "sid", store.Observation{Kind: "../x"}) },
		func() error { return d.OpenConn(ctx, store.Conn{ID: ".."}) },
	} {
		if bad() == nil {
			t.Error("unsafe path accepted")
		}
	}
}
