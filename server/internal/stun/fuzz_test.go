package stun

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net"
	"strings"
	"testing"
	"time"

	pionstun "github.com/pion/stun/v3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// FuzzDatagram gives the probe any datagram, as a socket does: anyone can send one, with a forged
// address. What it records of one is small, and what it hands on to pion is no longer.
func FuzzDatagram(f *testing.F) {
	user, password, err := Credentials(testSecret, testNonce, time.Unix(1<<33, 0))
	if err != nil {
		f.Fatal(err)
	}
	const client, label = "198.51.100.7:5000", "192.0.2.1:3478"
	now := func() time.Time { return time.Unix(1<<32, 0) }
	srv, err := New(Config{Instance: "a", Secret: testSecret, Now: now}, probe.NewMemoryRecorder())
	if err != nil {
		f.Fatal(err)
	}
	cookie := srv.nonces.cookie(label, client, 1<<32-1)
	build := func(setters ...pionstun.Setter) []byte {
		m, err := pionstun.Build(append([]pionstun.Setter{pionstun.TransactionID}, setters...)...)
		if err != nil {
			f.Fatal(err)
		}
		return m.Raw
	}
	f.Add(build(pionstun.BindingRequest))
	f.Add(bareAllocate())
	f.Add(build(pionstun.NewType(pionstun.MethodAllocate, pionstun.ClassRequest), pionstun.NewUsername(user), pionstun.NewRealm(DefaultRealm),
		pionstun.NewNonce(cookie), pionstun.NewLongTermIntegrity(user, DefaultRealm, password), pionstun.Fingerprint))
	f.Add(build(pionstun.NewType(pionstun.MethodAllocate, pionstun.ClassErrorResponse), pionstun.CodeStaleNonce, pionstun.NewNonce("n"), pionstun.Fingerprint))
	f.Add(build(pionstun.BindingRequest, pionstun.NewSoftware(strings.Repeat("\x01", 700))))
	f.Add(build(pionstun.BindingRequest, pionstun.RawAttribute{Type: pionstun.AttrMessageIntegrity, Value: []byte{1}}))
	empty := build(pionstun.BindingRequest)
	f.Add(append(append(empty[:2:2], 0x05, 0xdc), append(empty[4:], make([]byte, 1500)...)...)) // 375 empty attributes
	f.Fuzz(func(t *testing.T, b []byte) {
		if len(b) >= maxMessage || !pionstun.IsMessage(b) {
			return // it goes no further
		}
		before := bytes.Clone(b)
		if tx, ok := decodeTransaction(b, "a", label, client); ok {
			data, err := json.Marshal(tx)
			if err != nil || len(data) > 12<<10 {
				t.Fatalf("a record of %d bytes, %v", len(data), err)
			}
		}
		if out, _ := srv.nonces.inbound(b, label, client); len(out) > len(b) {
			t.Fatalf("%d bytes become %d", len(b), len(out))
		}
		srv.nonces.outbound(b, label, client)
		if !bytes.Equal(b, before) {
			t.Fatal("the datagram was changed")
		}
	})
}

// Requests that the probe gives up, because more come than may wait, leave a line in the log.
func TestLostRecordsAreLogged(t *testing.T) {
	var logs bytes.Buffer
	srv, err := New(Config{Instance: "a", Secret: testSecret, Logger: slog.New(slog.NewTextHandler(&logs, nil))}, probe.NewMemoryRecorder())
	if err != nil {
		t.Fatal(err)
	}
	for range recordShare + 100 { // one network's records, past its places
		srv.record(testNonce, networkOf(1), time.Now(), tx("Binding", ""))
	}
	srv.attr = newAttributorLimits(time.Hour, time.Hour, 4, 4, 4, 4)
	from := &net.UDPAddr{IP: net.IPv4(198, 51, 100, 7), Port: 5000}
	for range 10 { // requests that wait for their page's credentials, past their places
		srv.received("192.0.2.1:3478", request(), from)
	}
	srv.losses.Flush()
	if want := "instance=a count=106"; !strings.Contains(logs.String(), want) || strings.Count(logs.String(), "\n") != 1 {
		t.Fatalf("the log: %s", &logs)
	}
	// Requests that no page claims are not its losses: anyone sends those.
	logs.Reset()
	srv.release(srv.attr.drain())
	srv.losses.Flush()
	if logs.Len() != 0 {
		t.Fatalf("the log: %s", &logs)
	}
}
