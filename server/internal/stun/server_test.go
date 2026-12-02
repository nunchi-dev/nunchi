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

func startServer(t *testing.T, sink probe.Sink, conns ...net.PacketConn) *Server {
	t.Helper()
	srv, err := NewServer(Config{
		Instance:   "a",
		Secret:     testSecret,
		Sink:       sink,
		HoldWindow: 300 * time.Millisecond,
	}, conns...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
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

type stunLine struct {
	Kind        string `json:"kind"`
	Server      string `json:"server"`
	Client      string `json:"client"`
	Method      string `json:"method"`
	Username    string `json:"username"`
	Raw         string `json:"raw"`
	Attribution string `json:"attribution"`
	Verdict     *bool  `json:"verdict"`
}

func decode(t *testing.T, obs probe.Observation) stunLine {
	t.Helper()
	if obs.File != probe.FileSTUN || obs.Signal != probe.SignalICE {
		t.Fatalf("unexpected observation target %s %s", obs.Signal, obs.File)
	}
	var l stunLine
	if err := json.Unmarshal(obs.Record, &l); err != nil {
		t.Fatal(err)
	}
	return l
}

func TestServerRecordsAndAttributesRequests(t *testing.T) {
	sink := probe.NewMemorySink()
	pcA, pcA2 := listen(t), listen(t)
	startServer(t, sink, pcA, pcA2)

	user, cred := Credentials(testSecret, testToken, time.Now().Add(time.Minute))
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
	// A request to the alternate port without an authentication there stays unattributed.
	if _, err := c.SendBindingRequestTo(pcA2.LocalAddr()); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err = sink.WaitFor(ctx, func(all []probe.Observation) bool {
		attributed, unattributed := 0, 0
		for _, o := range all {
			if o.Token == testToken {
				attributed++
			} else {
				unattributed++
			}
		}
		// Binding + Allocate (401) + Allocate (authenticated) + turn-auth; alternate-port Binding.
		return attributed >= 4 && unattributed >= 1
	})
	if err != nil {
		t.Fatalf("observations: %+v", sink.All())
	}

	var sawAuth, sawCredential, sawSource bool
	for _, o := range sink.ByToken(testToken) {
		l := decode(t, o)
		if l.Client != conn.LocalAddr().String() || l.Server != pcA.LocalAddr().String() {
			t.Errorf("record addresses %s -> %s", l.Client, l.Server)
		}
		switch {
		case l.Kind == KindTURNAuth:
			sawAuth = l.Verdict != nil && *l.Verdict && l.Method == "Allocate" && l.Username == user
		case l.Kind == KindSTUN && l.Attribution == AttributedByCredential:
			sawCredential = l.Method == "Allocate" && l.Username == user
		case l.Kind == KindSTUN && l.Attribution == AttributedBySource:
			sawSource = true
		}
		if l.Kind == KindSTUN {
			raw, err := base64.StdEncoding.DecodeString(l.Raw)
			if err != nil || !pionstun.IsMessage(raw) {
				t.Errorf("raw message not preserved: %q", l.Raw)
			}
		}
	}
	if !sawAuth || !sawCredential || !sawSource {
		t.Fatalf("auth=%v credential=%v source=%v in %+v", sawAuth, sawCredential, sawSource, sink.ByToken(testToken))
	}
	for _, o := range sink.All() {
		if o.Token == "" {
			if l := decode(t, o); l.Server != pcA2.LocalAddr().String() || l.Attribution != Unattributed {
				t.Errorf("unexpected unattributed record %+v", l)
			}
		}
	}
}

func TestServerRejectsBadCredentials(t *testing.T) {
	sink := probe.NewMemorySink()
	pc := listen(t)
	startServer(t, sink, pc)

	user, _ := Credentials(testSecret, testToken, time.Now().Add(time.Minute))
	c, _ := newClient(t, pc.LocalAddr(), user, "wrong-password")
	if _, err := c.Allocate(); err == nil {
		t.Fatal("allocation with a wrong password succeeded")
	}
	expired, cred := Credentials(testSecret, testToken, time.Now().Add(-time.Minute))
	c2, _ := newClient(t, pc.LocalAddr(), expired, cred)
	if _, err := c2.Allocate(); err == nil {
		t.Fatal("allocation with expired credentials succeeded")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := sink.WaitFor(ctx, func(all []probe.Observation) bool {
		failed := false
		for _, o := range all {
			var l stunLine
			_ = json.Unmarshal(o.Record, &l)
			failed = failed || (l.Kind == KindTURNAuth && l.Verdict != nil && !*l.Verdict)
		}
		return failed && len(all) >= 5
	})
	if err != nil {
		t.Fatalf("observations: %+v", sink.All())
	}
	if got := sink.ByToken(testToken); len(got) != 0 {
		t.Fatalf("records attributed without valid credentials: %+v", got)
	}
}

func TestServerDrainsOnClose(t *testing.T) {
	sink := probe.NewMemorySink()
	pc := listen(t)
	srv, err := NewServer(Config{Instance: "a", Sink: sink, HoldWindow: time.Hour}, pc)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := newClient(t, pc.LocalAddr(), "", "")
	if _, err := c.SendBindingRequest(); err != nil {
		t.Fatal(err)
	}
	if err := srv.Close(); err != nil {
		t.Fatal(err)
	}
	if got := len(sink.All()); got != 1 {
		t.Fatalf("%d records after Close, want 1", got)
	}
}
