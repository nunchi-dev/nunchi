package dnsauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// Against the evidence store itself rather than probe.MemoryRecorder: two instances number one
// page's queries and fetch in the store, the store takes queries from the first eight resolver
// networks, and each instance that refuses the resolver's query leaves one mark.
func TestProbesRecordInTheEvidenceStore(t *testing.T) {
	ctx := context.Background()
	st := store.New(store.NewMemoryBackend(time.Now), store.NewMemoryBlobs(), store.Options{})
	sid := store.NewID("s")
	if _, _, err := st.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	nonce, err := st.IssueNonce(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	var srvs []*Server
	for _, instance := range []string{"ns1", "ns2"} {
		srv, err := New(Config{Instance: instance, Zone: zone, Key: testKey, A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, st)
		if err != nil {
			t.Fatal(err)
		}
		srvs = append(srvs, srv)
	}
	host, _ := srvs[0].ProbeHost(nonce)
	name := "x." + host + "."

	type record struct {
		Type string `json:"type"`
		Seq  int    `json:"seq"`
		Name string `json:"name"`
	}
	read := func() (records []record, marks []record) {
		t.Helper()
		obs, err := st.SessionObservations(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		for _, o := range obs {
			var r record
			if err := json.Unmarshal(o.Data, &r); err != nil {
				t.Fatal(err)
			}
			if r.Type == "refused" {
				marks = append(marks, r)
			} else {
				records = append(records, r)
			}
		}
		return records, marks
	}
	// settled counts the queries and fetches the store took or refused.
	settled := func() int {
		records, _ := read()
		n := len(records)
		for _, srv := range srvs {
			_, dropped := srv.Dropped()
			n += int(dropped)
		}
		return n
	}
	wait := func(want int) {
		t.Helper()
		for deadline := time.Now().Add(3 * time.Second); settled() < want; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("%d of %d queries and fetches settled", settled(), want)
			}
		}
	}

	for i := range maxResolverNetworks {
		askFrom(t, srvs[i%2], fmt.Sprintf("198.51.%d.7:5353", i), name)
		wait(i + 1)
	}
	mux := http.NewServeMux()
	srvs[0].RegisterRoutes(mux)
	req := httptest.NewRequest(http.MethodGet, "http://x"+srvs[0].FetchTarget(nonce), nil)
	req.Host = host
	mux.ServeHTTP(httptest.NewRecorder(), req)
	wait(maxResolverNetworks + 1)
	for i, srv := range srvs { // the resolver's query, refused at both instances
		askFrom(t, srv, resolver, name)
		wait(maxResolverNetworks + 2 + i)
	}

	records, marks := read()
	for deadline := time.Now().Add(3 * time.Second); len(marks) < len(srvs) && time.Now().Before(deadline); records, marks = read() {
		time.Sleep(5 * time.Millisecond)
	}
	if len(records) != maxResolverNetworks+1 {
		t.Fatalf("the store took %d records: %+v", len(records), records)
	}
	for i, r := range records {
		if r.Seq != i+1 {
			t.Errorf("record %d has seq %d", i, r.Seq)
		}
	}
	if fe := records[maxResolverNetworks]; fe.Type != "fetch" {
		t.Errorf("last record %+v, want the fetch", fe)
	}
	if len(marks) != len(srvs) {
		t.Fatalf("marks %+v, want one of each instance", marks)
	}
	for _, m := range marks {
		if m.Name != host || m.Seq != 0 {
			t.Errorf("mark %+v, want one for %s without seq", m, host)
		}
	}
	// The store counts what it refused: both queries.
	dropped, err := st.DroppedObservations(ctx, sid)
	if err != nil || dropped["dns"] != 2 {
		t.Fatalf("the store counts %v refused observations, %v; want 2 of dns", dropped, err)
	}
}

// failingBackend fails the store's last step of a mark, the append, some times.
type failingBackend struct {
	store.Backend
	fails atomic.Int32
}

func (b *failingBackend) Append(ctx context.Context, key string, ttl time.Duration, values ...[]byte) error {
	if b.fails.Add(-1) >= 0 {
		return errors.New("backend down")
	}
	return b.Backend.Append(ctx, key, ttl, values...)
}

// Review round 6, server-probes-r6-1: a write of the mark that fails in the store's last step,
// after its checks and counts, leaves nothing behind that refuses the next try.
func TestMarkSurvivesAFailedAppend(t *testing.T) {
	ctx := context.Background()
	b := &failingBackend{Backend: store.NewMemoryBackend(time.Now)}
	st := store.New(b, store.NewMemoryBlobs(), store.Options{})
	sid := store.NewID("s")
	if _, _, err := st.StartSession(ctx, sid); err != nil {
		t.Fatal(err)
	}
	nonce, err := st.IssueNonce(ctx, sid)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, st)
	if err != nil {
		t.Fatal(err)
	}
	srv.markDelay = 5 * time.Millisecond
	b.fails.Store(2)
	srv.markRefused(nonce, time.Now())
	count := func() int {
		obs, err := st.SessionObservations(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		return len(obs)
	}
	for deadline := time.Now().Add(3 * time.Second); count() == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the mark was not written after the append failed")
		}
	}
	if b.fails.Load() >= 0 || count() != 1 {
		t.Fatalf("%d marks, and %d failures left", count(), b.fails.Load())
	}
}

// finalStore is the evidence store, refusing marks with err and counting them.
type finalStore struct {
	*store.Store
	err   error
	marks atomic.Int32
}

func (s *finalStore) ObserveNonce(context.Context, string, store.Observation) error {
	s.marks.Add(1)
	return s.err
}

// Review round 7, server-probes-r7-2: a mark that the store refuses for good is not tried again,
// nor is a mark of the same nonce made for a later query.
func TestMarkRefusedForGoodIsNotTriedAgain(t *testing.T) {
	ctx := context.Background()
	for _, final := range []error{store.ErrNonceClosed, store.ErrObservationLate, store.ErrNonceFull, store.ErrSessionFull} {
		st := &finalStore{Store: store.New(store.NewMemoryBackend(time.Now), store.NewMemoryBlobs(), store.Options{}), err: final}
		sid := store.NewID("s")
		if _, _, err := st.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		nonce, err := st.IssueNonce(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		srv, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, st)
		if err != nil {
			t.Fatal(err)
		}
		srv.markRefused(nonce, time.Now())
		srv.markRefused(nonce, time.Now())
		srv.refused.mu.Lock()
		waiting := srv.refused.waiting
		srv.refused.mu.Unlock()
		if n := st.marks.Load(); n != 1 || waiting != 0 {
			t.Errorf("%v: %d writes, %d marks waiting; want one write", final, n, waiting)
		}
	}
}

// A nonce the store does not know costs no write of a mark.
func TestMarkOfAnUnknownNonceIsNotWritten(t *testing.T) {
	st := &finalStore{Store: store.New(store.NewMemoryBackend(time.Now), store.NewMemoryBlobs(), store.Options{})}
	srv, err := New(Config{Instance: "ns1", Zone: zone, Key: testKey, A: []netip.Addr{netip.MustParseAddr("10.77.0.10")}}, st)
	if err != nil {
		t.Fatal(err)
	}
	srv.markRefused(store.NewID("n"), time.Now())
	if n := st.marks.Load(); n != 0 || srv.refused.waiting != 0 {
		t.Fatalf("%d writes, %d marks waiting", n, srv.refused.waiting)
	}
}
