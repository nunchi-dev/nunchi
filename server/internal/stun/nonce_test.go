package stun

import (
	"context"
	"net"
	"testing"
	"time"

	pionstun "github.com/pion/stun/v3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// exchange sends msg from conn to server and returns the answer.
func exchange(t *testing.T, conn net.PacketConn, server net.Addr, msg []byte) *pionstun.Message {
	t.Helper()
	if _, err := conn.WriteTo(msg, server); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 2048)
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	n, _, err := conn.ReadFrom(buf)
	if err != nil {
		t.Fatal(err)
	}
	m := &pionstun.Message{Raw: buf[:n]}
	if err := m.Decode(); err != nil {
		t.Fatal(err)
	}
	return m
}

func errorCode(m *pionstun.Message) pionstun.ErrorCode {
	var e pionstun.ErrorCodeAttribute
	if e.GetFrom(m) != nil {
		return 0
	}
	return e.Code
}

// allocate builds a UDP Allocate request, signed with the credentials when nonce is not empty.
func allocate(t *testing.T, user, password, nonce string) []byte {
	t.Helper()
	setters := []pionstun.Setter{
		pionstun.TransactionID,
		pionstun.NewType(pionstun.MethodAllocate, pionstun.ClassRequest),
		pionstun.RawAttribute{Type: pionstun.AttrRequestedTransport, Value: []byte{17, 0, 0, 0}},
	}
	if nonce != "" {
		setters = append(setters, pionstun.NewUsername(user), pionstun.NewRealm(DefaultRealm),
			pionstun.NewNonce(nonce), pionstun.NewLongTermIntegrity(user, DefaultRealm, password))
	}
	m, err := pionstun.Build(append(setters, pionstun.Fingerprint)...)
	if err != nil {
		t.Fatal(err)
	}
	return m.Raw
}

// The review replayed a visitor's authenticated Allocate, seen on the wire, from another address.
// pion accepted it, because its NONCE is not tied to an address, so the replayer's address was
// recorded for the visitor's page: a turn-auth record, and its later Binding requests attributed
// by source (a second mapped address in the NAT mapping). The NONCE is now a cookie for the
// address it was sent to: the replay gets 438 Stale Nonce and adds nothing, and a NONCE the
// replayer gets for itself does not make the visitor's MESSAGE-INTEGRITY valid.
func TestReplayedAllocateFromAnotherAddress(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	rec.AddNonce(testNonce, "sid-stun")
	pc := listen(t)
	srv := serve(t, rec, 200*time.Millisecond, pc)
	server := pc.LocalAddr()
	user, password, err := Credentials(testSecret, testNonce, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}

	visitor := listen(t)
	defer visitor.Close()
	challenge := exchange(t, visitor, server, allocate(t, "", "", ""))
	var nonce pionstun.Nonce
	if errorCode(challenge) != pionstun.CodeUnauthorized || nonce.GetFrom(challenge) != nil {
		t.Fatalf("challenge: %v", challenge)
	}
	signed := allocate(t, user, password, nonce.String())
	if r := exchange(t, visitor, server, signed); errorCode(r) != pionstun.CodeAllocQuotaReached {
		t.Fatalf("the visitor's Allocate got %v, want 486 after authentication", r)
	}

	replayer, err := net.ListenPacket("udp4", "127.0.0.2:0")
	if err != nil {
		t.Fatal(err)
	}
	defer replayer.Close()
	stale := exchange(t, replayer, server, signed)
	var own pionstun.Nonce
	if errorCode(stale) != pionstun.CodeStaleNonce || own.GetFrom(stale) != nil || own.String() == nonce.String() {
		t.Fatalf("the replay got %v, want 438 with a NONCE of its own", stale)
	}
	m, _ := parseMessage(signed)
	forged, err := rebuild(m, own.String(), nil)
	if err != nil {
		t.Fatal(err)
	}
	if r := exchange(t, replayer, server, forged); errorCode(r) != pionstun.CodeBadRequest {
		t.Fatalf("the visitor's request with the replayer's NONCE got %v, want 400", r)
	}
	bind, err := pionstun.Build(pionstun.TransactionID, pionstun.BindingRequest, pionstun.Fingerprint)
	if err != nil {
		t.Fatal(err)
	}
	exchange(t, replayer, server, bind.Raw)

	// The forged Allocate fails authentication, and it and the Binding request wait for an
	// authentication from the replayer that never comes: three drops.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := rec.WaitFor(ctx, func() bool { return srv.Dropped() >= 3 && len(rec.ByNonce(testNonce)) >= 3 }); err != nil {
		t.Fatalf("dropped %d, recorded %d", srv.Dropped(), len(rec.ByNonce(testNonce)))
	}
	auths := 0
	for _, o := range rec.ByNonce(testNonce) {
		d := decode(t, o)
		if d.Client != visitor.LocalAddr().String() {
			t.Errorf("recorded for %s: %+v", d.Client, d)
		}
		if d.Type == TypeTURNAuth {
			auths++
		}
	}
	if auths != 1 {
		t.Fatalf("%d turn-auth records, want the visitor's one", auths)
	}
}

func TestNonceCookies(t *testing.T) {
	now := time.Unix(1767225600, 0)
	b := newNonceBinder(func() time.Time { return now }, nil)
	const server, client = "203.0.113.5:3478", "198.51.100.7:50000"
	c := b.cookie(server, client, uint32(now.Add(nonceLifetime).Unix()))
	if len(c) != 2*cookieLen || !b.valid(c, server, client) {
		t.Fatalf("cookie %q rejected", c)
	}
	for _, other := range [][2]string{
		{"203.0.113.5:3479", client},
		{server, "198.51.100.7:50001"},
		{server, "198.51.100.8:50000"},
	} {
		if b.valid(c, other[0], other[1]) {
			t.Errorf("cookie accepted at %s from %s", other[0], other[1])
		}
	}
	tampered := []byte(c)
	tampered[7] ^= 1 // the expiry
	if b.valid(string(tampered), server, client) || b.valid(c[:30], server, client) || b.valid("x"+c[1:], server, client) {
		t.Fatal("tampered cookie accepted")
	}
	if newNonceBinder(b.now, nil).valid(c, server, client) {
		t.Fatal("another key accepted the cookie")
	}
	now = now.Add(nonceLifetime)
	if b.valid(c, server, client) {
		t.Fatal("expired cookie accepted")
	}
}
