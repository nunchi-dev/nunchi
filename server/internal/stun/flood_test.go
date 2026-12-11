package stun

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	pionstun "github.com/pion/stun/v3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// networkOf returns a client network of its own for each i below 2^16.
func networkOf(i int) netip.Prefix {
	return netip.PrefixFrom(netip.AddrFrom4([4]byte{10, byte(i >> 8), byte(i), 0}), 24)
}

// scriptedConn is a socket whose datagrams, and the addresses they come from, are the test's. Its
// answers go to sent.
type scriptedConn struct {
	in     chan scripted
	closed chan struct{}
	once   sync.Once
	mu     sync.Mutex
	sent   map[string]int // answers by address
	bytes  map[string]int
}

type scripted struct {
	b    []byte
	from string
	err  error
}

func newScriptedConn() *scriptedConn {
	return &scriptedConn{in: make(chan scripted), closed: make(chan struct{}), sent: map[string]int{}, bytes: map[string]int{}}
}

func (c *scriptedConn) ReadFrom(p []byte) (int, net.Addr, error) {
	select {
	case d := <-c.in:
		if d.err != nil {
			return 0, nil, d.err
		}
		return copy(p, d.b), net.UDPAddrFromAddrPort(netip.MustParseAddrPort(d.from)), nil
	case <-c.closed:
		return 0, nil, net.ErrClosed
	}
}

func (c *scriptedConn) WriteTo(p []byte, to net.Addr) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sent[to.String()]++
	c.bytes[to.String()] += len(p)
	return len(p), nil
}

func (c *scriptedConn) answers(to string) (datagrams, bytes int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.sent[to], c.bytes[to]
}

func (c *scriptedConn) Close() error { c.once.Do(func() { close(c.closed) }); return nil }
func (c *scriptedConn) LocalAddr() net.Addr {
	return &net.UDPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 3478}
}
func (c *scriptedConn) SetDeadline(time.Time) error      { return nil }
func (c *scriptedConn) SetReadDeadline(time.Time) error  { return nil }
func (c *scriptedConn) SetWriteDeadline(time.Time) error { return nil }

func (c *scriptedConn) send(t *testing.T, from string, b []byte) {
	t.Helper()
	select {
	case c.in <- scripted{b: b, from: from}:
	case <-time.After(5 * time.Second):
		t.Fatal("the probe does not read")
	}
}

func bareAllocate() []byte {
	m := pionstun.MustBuild(pionstun.TransactionID, pionstun.NewType(pionstun.MethodAllocate, pionstun.ClassRequest))
	return m.Raw
}

// What a client network sends past its share of a minute is neither answered nor held, and the
// others are served as before. It bounds what a flood with the forged addresses of a network
// makes the probe send there, too: the answer to a request is at most five times its size.
func TestOneNetworkCannotFloodTheProbe(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	srv, err := New(Config{Instance: "a", Secret: testSecret, MaxPerNetwork: 20}, rec)
	if err != nil {
		t.Fatal(err)
	}
	pc := newScriptedConn()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ctx, pc) }()

	req := bareAllocate()
	for i := range 500 {
		pc.send(t, fmt.Sprintf("203.0.113.%d:5000", i%200), req)
	}
	pc.send(t, "198.51.100.7:5000", request())
	pc.send(t, "198.51.100.8:5000", req)
	pc.send(t, "203.0.113.1:5000", []byte("not STUN")) // the answers to all before this are sent
	total, bytes := 0, 0
	for i := range 200 {
		n, b := pc.answers(fmt.Sprintf("203.0.113.%d:5000", i))
		total, bytes = total+n, bytes+b
	}
	if total != 20 {
		t.Errorf("a network that sent 500 requests got %d answers, want 20", total)
	}
	if most := 5 * len(req) * total; bytes > most {
		t.Errorf("%d bytes for %d requests of %d bytes, more than five times as much", bytes, total, len(req))
	}
	for _, other := range []string{"198.51.100.7:5000", "198.51.100.8:5000"} {
		if n, _ := pc.answers(other); n != 1 {
			t.Errorf("%s, of another network, got %d answers", other, n)
		}
	}
	srv.attr.mu.Lock()
	held := srv.attr.held
	srv.attr.mu.Unlock()
	if held != 22 {
		t.Errorf("%d requests are held for attribution, want the 22 that were taken", held)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// Requests of forged sources, as many as there are places and each as large as it may be, hold
// only so much memory.
func TestHeldRequestsAreBounded(t *testing.T) {
	a := newAttributor(time.Hour, time.Minute)
	now := time.Unix(1000, 0)
	for i := range maxHeldRequests + 5000 {
		n := networkOf(i / 64) // 16 sources of four requests each: fewer sources than may wait
		a.packet(fmt.Sprintf("192.0.2.1:3478|%s:%d", n.Addr(), i/4%16), n, tx("Binding", ""), now)
	}
	count := 0
	a.pending.Range(func(_ string, l []pendingTx) bool { count += len(l); return true })
	if a.held != count || count > maxHeldRequests {
		t.Fatalf("%d requests are held, %d counted, at most %d", count, a.held, maxHeldRequests)
	}
	// One source that repeats itself, the claims and the end of the hold count right as well.
	b := newAttributorLimits(5*time.Second, time.Minute, 4, 4, 4, 3)
	for range 10 {
		b.packet("k", visitorIP, tx("Binding", ""), now)
	}
	b.packet("l", visitorIP, tx("Binding", ""), now.Add(time.Second))
	if b.held != 4 {
		t.Fatalf("held %d, want 4", b.held)
	}
	b.verified("k", visitorIP, testNonce, "u", now.Add(time.Second))
	if b.held != 1 {
		t.Fatalf("held %d after a claim, want 1", b.held)
	}
	b.expire(now.Add(time.Minute))
	if b.held != 0 {
		t.Fatalf("held %d after the hold, want 0", b.held)
	}
	for i := range 6 { // of which two sources make room
		b.packet(fmt.Sprint("m", i), visitorIP, tx("Binding", ""), now)
	}
	if b.held != 4 {
		t.Fatalf("held %d of evicted sources, want 4", b.held)
	}
	if n := len(b.drain()); n != 4 || b.held != 0 {
		t.Fatalf("drained %d, %d left", n, b.held)
	}
}

// The records of one network do not fill the queue that the records of all wait in.
func TestOneNetworkDoesNotFillTheQueue(t *testing.T) {
	srv, err := New(Config{Instance: "a", Secret: testSecret}, probe.NewMemoryRecorder())
	if err != nil {
		t.Fatal(err)
	}
	for range recordQueue {
		srv.record(testNonce, networkOf(1), time.Now(), tx("Binding", ""))
	}
	if n := len(srv.queue); n != recordShare {
		t.Fatalf("a network holds %d places, want %d", n, recordShare)
	}
	srv.record(testNonce, networkOf(2), time.Now(), tx("Binding", ""))
	if n := len(srv.queue); n != recordShare+1 {
		t.Fatal("another network's record is not queued")
	}
	srv.write(<-srv.queue)
	srv.record(testNonce, networkOf(1), time.Now(), tx("Binding", ""))
	if n := len(srv.queue); n != recordShare+1 {
		t.Fatal("a record that was written leaves no place")
	}
}

// pion stops serving a socket at the first error of a read. An error that passes must not end the
// probe, and the end of the socket must not go unnoticed.
func TestReadErrors(t *testing.T) {
	srv, err := New(Config{Instance: "a", Secret: testSecret}, probe.NewMemoryRecorder())
	if err != nil {
		t.Fatal(err)
	}
	pc := newScriptedConn()
	done := make(chan error, 1)
	go func() { done <- srv.Serve(context.Background(), pc) }()
	pc.in <- scripted{err: errors.New("connection refused")}
	pc.send(t, "198.51.100.7:5000", request())
	pc.send(t, "198.51.100.7:5000", []byte("not STUN"))
	if n, _ := pc.answers("198.51.100.7:5000"); n != 1 {
		t.Fatalf("%d answers after an error that passed", n)
	}
	pc.Close()
	select {
	case err := <-done:
		if !errors.Is(err, net.ErrClosed) {
			t.Fatalf("Serve = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve goes on without its socket")
	}
}

// The TURN part relays to nobody: no request of a client that holds valid credentials gets an
// allocation, a permission or a channel, towards no address, loopback and private ones included,
// and nothing is sent to one.
func TestNothingIsRelayed(t *testing.T) {
	rec := probe.NewMemoryRecorder()
	rec.AddNonce(testNonce, "sid")
	pc := listen(t)
	serve(t, rec, 200*time.Millisecond, pc)
	target := listen(t) // where an open relay would send to
	defer target.Close()
	user, cred, err := Credentials(testSecret, testNonce, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	client := listen(t)
	defer client.Close()
	key := pionstun.NewLongTermIntegrity(user, DefaultRealm, cred)
	var nonce pionstun.Nonce
	ask := func(method pionstun.Method, extra ...pionstun.Setter) *pionstun.Message {
		t.Helper()
		set := append([]pionstun.Setter{pionstun.TransactionID, pionstun.NewType(method, pionstun.ClassRequest)}, extra...)
		if len(nonce) > 0 {
			set = append(set, pionstun.NewUsername(user), pionstun.NewRealm(DefaultRealm), nonce, key)
		}
		if _, err := client.WriteTo(pionstun.MustBuild(set...).Raw, pc.LocalAddr()); err != nil {
			t.Fatal(err)
		}
		client.SetReadDeadline(time.Now().Add(5 * time.Second))
		buf := make([]byte, 1500)
		n, _, err := client.ReadFrom(buf)
		if err != nil {
			t.Fatalf("%v: %v", method, err)
		}
		m := &pionstun.Message{Raw: buf[:n]}
		if err := m.Decode(); err != nil {
			t.Fatal(err)
		}
		return m
	}
	udp := pionstun.RawAttribute{Type: pionstun.AttrRequestedTransport, Value: []byte{17, 0, 0, 0}}
	if err := nonce.GetFrom(ask(pionstun.MethodAllocate, udp)); err != nil {
		t.Fatal(err)
	}
	to := target.LocalAddr().(*net.UDPAddr)
	peers := []*net.UDPAddr{to, {IP: net.IPv4(10, 0, 0, 1), Port: 80}, {IP: net.IPv4(192, 0, 2, 9), Port: 80}}
	for _, transport := range []byte{17, 6} {
		tr := pionstun.RawAttribute{Type: pionstun.AttrRequestedTransport, Value: []byte{transport, 0, 0, 0}}
		for _, extra := range [][]pionstun.Setter{{tr}, {tr, pionstun.RawAttribute{Type: pionstun.AttrEvenPort, Value: []byte{0x80}}}} {
			if m := ask(pionstun.MethodAllocate, extra...); m.Type.Class != pionstun.ClassErrorResponse || m.Contains(pionstun.AttrXORRelayedAddress) {
				t.Errorf("Allocate = %v", m)
			}
		}
	}
	for _, peer := range peers {
		addr := &pionstun.XORMappedAddress{IP: peer.IP.To4(), Port: peer.Port}
		peerAttr := setterFunc(func(m *pionstun.Message) error { return addr.AddToAs(m, pionstun.AttrXORPeerAddress) })
		// Without an allocation, pion answers these not at all.
		for _, method := range []pionstun.Method{pionstun.MethodCreatePermission, pionstun.MethodChannelBind} {
			m := pionstun.MustBuild(pionstun.TransactionID, pionstun.NewType(method, pionstun.ClassRequest), peerAttr,
				pionstun.RawAttribute{Type: pionstun.AttrChannelNumber, Value: []byte{0x40, 0, 0, 0}},
				pionstun.NewUsername(user), pionstun.NewRealm(DefaultRealm), nonce, key)
			client.WriteTo(m.Raw, pc.LocalAddr())
		}
		data := pionstun.MustBuild(pionstun.TransactionID, pionstun.NewType(pionstun.MethodSend, pionstun.ClassIndication), peerAttr,
			pionstun.RawAttribute{Type: pionstun.AttrData, Value: []byte("relayed")})
		client.WriteTo(data.Raw, pc.LocalAddr())
	}
	client.WriteTo([]byte{0x40, 0, 0, 7, 'r', 'e', 'l', 'a', 'y', 'e', 'd', 0}, pc.LocalAddr()) // ChannelData
	if m := ask(pionstun.MethodBinding); m.Type.Class != pionstun.ClassSuccessResponse {
		t.Errorf("Binding = %v", m)
	}
	target.SetReadDeadline(time.Now().Add(300 * time.Millisecond))
	if n, from, err := target.ReadFrom(make([]byte, 1500)); err == nil {
		t.Errorf("%d bytes were relayed from %v", n, from)
	}
}

type setterFunc func(*pionstun.Message) error

func (f setterFunc) AddTo(m *pionstun.Message) error { return f(m) }

// The listeners of one process have the addresses that clients know them by, whatever they are
// bound to: without these, two behind one NAT are one to the NAT classification.
func TestPublicAddressesNameTheListeners(t *testing.T) {
	st := store.New(store.NewMemoryBackend(nil), store.NewMemoryBlobs(), store.Options{})
	ctx := context.Background()
	sid := store.NewID("s")
	if _, _, err := st.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	nonce, err := st.IssueNonce(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	public := []netip.AddrPort{netip.MustParseAddrPort("203.0.113.1:3478"), netip.MustParseAddrPort("203.0.113.2:3478")}
	a, b := listen(t), listen(t)
	srv, err := New(Config{Instance: "a", Secret: testSecret, Public: public, HoldWindow: 100 * time.Millisecond}, st)
	if err != nil {
		t.Fatal(err)
	}
	if err := srv.Serve(ctx, a); err == nil || !strings.Contains(err.Error(), "2 public addresses for 1 sockets") {
		t.Fatalf("Serve on one socket = %v", err)
	}
	sctx, cancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- srv.Serve(sctx, a, b) }()
	user, cred, err := Credentials(testSecret, nonce, time.Now().Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	for _, pc := range []net.PacketConn{a, b} {
		c, _ := newClient(t, pc.LocalAddr(), user, cred)
		_, _ = c.Allocate()
	}
	var servers []string
	for deadline := time.Now().Add(5 * time.Second); len(servers) < 2 && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		obs, err := st.SessionObservations(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		for _, o := range obs {
			if d := decode(t, o); !slices.Contains(servers, d.Server) {
				servers = append(servers, d.Server)
			}
		}
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	slices.Sort(servers)
	if want := []string{"203.0.113.1:3478", "203.0.113.2:3478"}; !slices.Equal(servers, want) {
		t.Fatalf("probe addresses %v, want %v", servers, want)
	}
}
