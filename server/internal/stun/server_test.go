package stun

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"testing"
	"time"

	"github.com/pion/logging"
	pionstun "github.com/pion/stun/v3"
	"github.com/pion/turn/v4"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

var testSecret = []byte("lab-turn-secret-0123456789abcdef")

func listen(t *testing.T) net.PacketConn {
	t.Helper()
	pc, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	return pc
}

// serve runs a module on conns until the test ends and returns it.
func serve(t *testing.T, rec store.Recorder, hold time.Duration, conns ...net.PacketConn) *Server {
	t.Helper()
	srv, err := New(Config{Instance: "a", Secret: testSecret, HoldWindow: hold}, rec)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, conns...) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return srv
}

func newClient(t *testing.T, server net.Addr, username, password string) (*turn.Client, net.PacketConn) {
	t.Helper()
	conn := listen(t)
	quiet := logging.NewDefaultLoggerFactory()
	quiet.Writer = io.Discard
	c, err := turn.NewClient(&turn.ClientConfig{
		STUNServerAddr: server.String(),
		TURNServerAddr: server.String(),
		Username:       username,
		Password:       password,
		Realm:          DefaultRealm,
		Conn:           conn,
		LoggerFactory:  quiet,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Listen(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(); _ = conn.Close() })
	return c, conn
}

type stunData struct {
	Type        string `json:"type"`
	Server      string `json:"server"`
	Client      string `json:"client"`
	Method      string `json:"method"`
	Username    string `json:"username"`
	Raw         string `json:"raw"`
	Attribution string `json:"attribution"`
	Verdict     *bool  `json:"verdict"`
}

func decode(t *testing.T, obs store.Observation) stunData {
	t.Helper()
	if obs.Kind != store.ObservationSTUN || obs.Signal != probe.SignalICE || obs.At.IsZero() {
		t.Fatalf("unexpected observation %+v", obs)
	}
	var d stunData
	if err := json.Unmarshal(obs.Data, &d); err != nil {
		t.Fatal(err)
	}
	return d
}

func TestNewValidates(t *testing.T) {
	if _, err := New(Config{}, nil); err == nil {
		t.Fatal("nil recorder accepted")
	}
	srv, err := New(Config{}, probe.NewMemoryRecorder())
	if err != nil || srv.Name() != "stun" {
		t.Fatalf("New = %v, %v", srv, err)
	}
	if err := srv.Run(context.Background()); err == nil {
		t.Fatal("Run without listeners succeeded")
	}
}

func TestServerRecordsAndAttributesRequests(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	rec.AddNonce(testNonce, "sid-stun") // the front server issues the nonce with the credentials
	pcA, pcA2 := listen(t), listen(t)
	srv := serve(t, rec, 300*time.Millisecond, pcA, pcA2)

	user, cred, err := Credentials(testSecret, testNonce, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	c, conn := newClient(t, pcA.LocalAddr(), user, cred)

	mapped, err := c.SendBindingRequestTo(pcA.LocalAddr())
	if err != nil {
		t.Fatal(err)
	}
	if mapped.String() != conn.LocalAddr().String() {
		t.Fatalf("mapped address %s, want %s", mapped, conn.LocalAddr())
	}
	if _, err := c.Allocate(); err == nil {
		t.Fatal("allocation granted; the probe must never relay")
	}
	// A request to the alternate port without an authentication there cannot be tied to a page.
	if _, err := c.SendBindingRequestTo(pcA2.LocalAddr()); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// Binding + Allocate (401) + Allocate (authenticated) + turn-auth, and the dropped Binding.
	err = rec.WaitFor(ctx, func() bool { return len(rec.ByNonce(testNonce)) >= 4 && srv.Dropped() >= 1 })
	if err != nil {
		t.Fatalf("observations %+v, dropped %d", rec.ByNonce(testNonce), srv.Dropped())
	}

	var sawAuth, sawCredential, sawSource bool
	for _, o := range rec.ByNonce(testNonce) {
		if o.Nonce != testNonce {
			t.Errorf("observation nonce %q", o.Nonce)
		}
		d := decode(t, o)
		if d.Client != conn.LocalAddr().String() || d.Server != pcA.LocalAddr().String() {
			t.Errorf("record addresses %s -> %s", d.Client, d.Server)
		}
		switch {
		case d.Type == TypeTURNAuth:
			sawAuth = d.Verdict != nil && *d.Verdict && d.Method == "Allocate" && d.Username == user
		case d.Type == TypeMessage && d.Attribution == AttributedByCredential:
			sawCredential = d.Method == "Allocate" && d.Username == user
		case d.Type == TypeMessage && d.Attribution == AttributedBySource:
			sawSource = true
		}
		if d.Type == TypeMessage {
			raw, err := base64.StdEncoding.DecodeString(d.Raw)
			if err != nil || !pionstun.IsMessage(raw) {
				t.Errorf("raw message not preserved: %q", d.Raw)
			}
		}
	}
	if !sawAuth || !sawCredential || !sawSource {
		t.Fatalf("auth=%v credential=%v source=%v in %+v", sawAuth, sawCredential, sawSource, rec.ByNonce(testNonce))
	}
}

func TestServerRejectsBadCredentials(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	pc := listen(t)
	srv := serve(t, rec, 200*time.Millisecond, pc)

	user, _, _ := Credentials(testSecret, testNonce, time.Now().Add(time.Minute))
	c, _ := newClient(t, pc.LocalAddr(), user, "wrong-password")
	if _, err := c.Allocate(); err == nil {
		t.Fatal("allocation with a wrong password succeeded")
	}
	expired, cred, _ := Credentials(testSecret, testNonce, time.Now().Add(-time.Minute))
	c2, _ := newClient(t, pc.LocalAddr(), expired, cred)
	if _, err := c2.Allocate(); err == nil {
		t.Fatal("allocation with expired credentials succeeded")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rec.WaitFor(ctx, func() bool { return srv.Dropped() >= 4 }); err != nil {
		t.Fatalf("dropped %d", srv.Dropped())
	}
	if got := rec.ByNonce(testNonce); len(got) != 0 {
		t.Fatalf("records attributed without valid credentials: %+v", got)
	}
}

func TestServeDrainsOnCancel(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	pc := listen(t)
	srv, err := New(Config{Instance: "a", HoldWindow: time.Hour}, rec)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, pc) }()
	c, _ := newClient(t, pc.LocalAddr(), "", "")
	if _, err := c.SendBindingRequest(); err != nil {
		t.Fatal(err)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if srv.Dropped() != 1 {
		t.Fatalf("dropped %d after shutdown, want 1", srv.Dropped())
	}
}

// TURN credentials for a nonce that a payload consumed (copied out of a bundle, or replayed off
// the wire) still authenticate with pion, but add nothing: the probe gate refuses the nonce.
func TestConsumedNonceAddsNoSTUNEvidence(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	used := store.NewID("n")
	rec.AddNonce(used, "victim")
	rec.ConsumeNonce(used)
	pc := listen(t)
	srv := serve(t, rec, 100*time.Millisecond, pc)
	user, cred, err := Credentials(testSecret, used, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	c, _ := newClient(t, pc.LocalAddr(), user, cred)
	if _, err := c.SendBindingRequestTo(pc.LocalAddr()); err != nil {
		t.Fatal(err)
	}
	_, _ = c.Allocate()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rec.WaitFor(ctx, func() bool { return srv.Dropped() >= 4 }); err != nil {
		t.Fatalf("dropped %d", srv.Dropped())
	}
	if obs := rec.ByNonce(used); len(obs) != 0 {
		t.Fatalf("recorded %d observations for a consumed nonce", len(obs))
	}
}

// However many requests an authenticated source sends, its nonce adds at most its budget.
func TestSTUNRecordsPerNonceAreBudgeted(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	rec.AddNonce(testNonce, "sid-stun")
	pc := listen(t)
	srv, err := New(Config{Instance: "a", Secret: testSecret, HoldWindow: 100 * time.Millisecond, Budget: probe.Budget{Records: 6, Bytes: 1 << 20}}, rec)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, pc) }()
	defer func() {
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	user, cred, err := Credentials(testSecret, testNonce, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	c, _ := newClient(t, pc.LocalAddr(), user, cred)
	_, _ = c.Allocate() // authenticates the source
	for range 40 {
		if _, err := c.SendBindingRequestTo(pc.LocalAddr()); err != nil {
			t.Fatal(err)
		}
	}
	wctx, wcancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer wcancel()
	if err := rec.WaitFor(wctx, func() bool { return len(rec.ByNonce(testNonce))+srv.Dropped() >= 43 }); err != nil {
		t.Fatalf("recorded %d, dropped %d", len(rec.ByNonce(testNonce)), srv.Dropped())
	}
	if n := len(rec.ByNonce(testNonce)); n != 6 {
		t.Fatalf("recorded %d observations, want the budget of 6", n)
	}
}
