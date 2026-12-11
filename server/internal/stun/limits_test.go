package stun

import (
	"bytes"
	"encoding/base64"
	"log/slog"
	"strings"
	"testing"
	"time"

	pionstun "github.com/pion/stun/v3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// request builds a Binding request whose attributes are given as type and value pairs.
func request(attrs ...any) []byte {
	m := new(pionstun.Message)
	m.Type = pionstun.BindingRequest
	m.TransactionID = pionstun.NewTransactionID()
	m.WriteHeader()
	for i := 0; i < len(attrs); i += 2 {
		m.Add(attrs[i].(pionstun.AttrType), attrs[i+1].([]byte))
	}
	return m.Raw
}

// The store takes at most probe.MaxObservationBytes per observation. The longest message the
// module reads is maxMessage bytes, and no such message makes a record over 12 KiB: the cases
// are the ones that take the most JSON for their size (a control character in USERNAME or
// SOFTWARE takes six JSON bytes and an invalid byte up to six; an attribute without a value takes
// a number in the attribute list for four bytes of message). A longer message is not recorded.
func TestRecordsStayUnderTheStoreLimit(t *testing.T) {
	const most = maxMessage - 20 - 4 // one attribute value filling the message
	empty := make([]any, 0, 2*(maxMessage-20)/4)
	for range (maxMessage - 20) / 4 {
		empty = append(empty, pionstun.AttrType(0xffff), []byte(nil))
	}
	cases := map[string][]byte{
		"username of control characters": request(pionstun.AttrUsername, bytes.Repeat([]byte{1}, most)),
		"software of invalid bytes":      request(pionstun.AttrSoftware, bytes.Repeat([]byte{0xff}, most)),
		"username and software": request(
			pionstun.AttrUsername, bytes.Repeat([]byte("<"), most/2),
			pionstun.AttrSoftware, bytes.Repeat([]byte{0x7f, 0x1f}, (most/2-4)/2)),
		"attributes without values": request(empty...),
	}
	for name, raw := range cases {
		if len(raw) != maxMessage {
			t.Fatalf("%s: the message has %d bytes, want %d", name, len(raw), maxMessage)
		}
		tx, ok := decodeTransaction(raw, "stun-a", "[2001:db8::1]:3478", "[2001:db8:ffff:ffff:ffff:ffff:ffff:ffff]:65535")
		if !ok {
			t.Fatalf("%s: not decoded", name)
		}
		tx.Attribution = AttributedBySource // what attribution changes in a record; the longest value
		obs, err := probe.Observe(probe.KindSTUN, probe.SignalICE, time.Now(), "", testNonce, tx)
		if err != nil {
			t.Fatal(err)
		}
		if len(obs.Data) > 12<<10 || len(obs.Data) > probe.MaxObservationBytes/2 {
			t.Errorf("%s: a record of %d bytes", name, len(obs.Data))
		}
		if got, _ := base64.StdEncoding.DecodeString(tx.Raw); !bytes.Equal(got, raw) {
			t.Errorf("%s: the record does not hold the message as received", name)
		}
	}
	long := request(pionstun.AttrUsername, bytes.Repeat([]byte{1}, most+4))
	if _, ok := decodeTransaction(long, "stun-a", "192.0.2.1:3478", "198.51.100.7:40000"); ok || len(long) != maxMessage+4 {
		t.Fatalf("a message of %d bytes was decoded", len(long))
	}
}

// A record refused because its nonce closed warns only when it waited for a writer: that is a
// store backlog losing evidence. A request sent after its page's payload is refused the same
// way, at once, and used to raise the same warning although nothing was lost.
func TestOnlyRecordsThatWaitedWarn(t *testing.T) {
	var logs bytes.Buffer
	now := time.Unix(1_800_000_000, 0)
	clock := func() time.Time { return now }
	rec := probe.NewMemoryRecorder()
	rec.Now = clock
	nonce := store.NewID("n")
	rec.AddNonce(nonce, "sid")
	rec.ConsumeNonce(nonce)
	srv, err := New(Config{Instance: "a", Secret: testSecret, Now: clock, Logger: slog.New(slog.NewTextHandler(&logs, nil))}, rec)
	if err != nil {
		t.Fatal(err)
	}
	// write hands the writers a record that then waits for wait.
	write := func(wait time.Duration) {
		srv.record(nonce, visitorIP, now, tx("Binding", ""))
		r := <-srv.queue
		now = now.Add(wait)
		srv.write(r)
	}
	warnings := func() int { return strings.Count(logs.String(), "refused because their nonce had closed") }

	write(5 * time.Millisecond)
	write(backlogWait - time.Millisecond)
	if srv.Dropped() != 2 || logs.Len() != 0 {
		t.Fatalf("records that did not wait: dropped %d, logged %q", srv.Dropped(), logs.String())
	}
	write(2 * time.Second)
	if warnings() != 1 || !strings.Contains(logs.String(), "count=1") || !strings.Contains(logs.String(), "waited=2s") {
		t.Fatalf("a record that waited 2 s: %q", logs.String())
	}
	write(3 * time.Second) // within 10 s of the last warning: counted, not logged
	write(time.Millisecond)
	write(3 * time.Second)
	if warnings() != 1 {
		t.Fatalf("warnings are not limited: %q", logs.String())
	}
	now = now.Add(10 * time.Second)
	write(backlogWait)
	if warnings() != 2 || !strings.Contains(logs.String(), "count=3") || srv.Dropped() != 7 {
		t.Fatalf("after 10 s: dropped %d, logged %q", srv.Dropped(), logs.String())
	}
	if n := len(rec.ByNonce(nonce)); n != 0 {
		t.Fatalf("%d records stored for a consumed nonce", n)
	}
}
