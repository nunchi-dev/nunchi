package stun

import (
	"context"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// slowStore is the evidence store with 3 ms observation writes.
type slowStore struct{ *store.Store }

func (s slowStore) ObserveNonce(ctx context.Context, nonce string, obs store.Observation) error {
	time.Sleep(3 * time.Millisecond)
	return s.Store.ObserveNonce(ctx, nonce, obs)
}

// The review's burst (server-probes-r2-1) against the evidence store itself: 100 visitors, 30 STUN
// records each, payloads claimed 150 ms later while the writers are still busy. Every record made
// before its payload is kept, and one made after is refused.
func TestEvidenceStoreKeepsRecordsMadeBeforeThePayload(t *testing.T) {
	ctx := context.Background()
	st := store.New(store.NewMemoryBackend(time.Now), nil, store.Options{})
	srv, err := New(Config{Instance: "a", Secret: testSecret}, slowStore{st})
	if err != nil {
		t.Fatal(err)
	}
	stop, done := make(chan struct{}), make(chan struct{})
	go srv.writeRecords(stop, done)

	type visitor struct{ sid, nonce string }
	var vs []visitor
	for range 100 {
		sid := store.NewID("s")
		if _, _, err := st.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		n, err := st.IssueNonce(ctx, sid)
		if err != nil {
			t.Fatal(err)
		}
		vs = append(vs, visitor{sid, n})
		for range 30 {
			srv.record(n, networkOf(len(vs)), time.Now(), tx("Binding", ""))
		}
	}
	time.Sleep(150 * time.Millisecond)
	for _, v := range vs {
		c, err := st.ClaimPayload(ctx, v.sid, store.NewID("p"), v.nonce, true)
		if err != nil || c != store.Claimed {
			t.Fatalf("claim: %v %v", c, err)
		}
	}
	claimed := time.Now()
	close(stop)
	<-done
	t.Logf("writers finished %v after the claims", time.Since(claimed))

	kept, none := 0, 0
	for _, v := range vs {
		obs, err := st.SessionObservations(ctx, v.sid)
		if err != nil {
			t.Fatal(err)
		}
		kept += len(obs)
		if len(obs) == 0 {
			none++
		}
	}
	if kept != 3000 || none > 0 {
		t.Fatalf("kept %d of 3000 records; %d visitors kept none (dropped %d)", kept, none, srv.Dropped())
	}
	// A record made after the claim is refused.
	srv2stop, srv2done := make(chan struct{}), make(chan struct{})
	go srv.writeRecords(srv2stop, srv2done)
	srv.record(vs[0].nonce, networkOf(1), time.Now(), tx("Binding", ""))
	close(srv2stop)
	<-srv2done
	if obs, _ := st.SessionObservations(ctx, vs[0].sid); len(obs) != 30 {
		t.Fatalf("a record made after the payload was kept: %d observations", len(obs))
	}
}
