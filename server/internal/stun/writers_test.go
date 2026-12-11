package stun

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// slowRecorder takes 3 ms per write, like a remote store. Like W3's store, the MemoryRecorder
// under it refuses the nonces a payload has consumed.
type slowRecorder struct {
	*probe.MemoryRecorder
}

func (r *slowRecorder) ObserveNonce(ctx context.Context, nonce string, obs store.Observation) error {
	time.Sleep(3 * time.Millisecond)
	return r.MemoryRecorder.ObserveNonce(ctx, nonce, obs)
}

// The review's burst: 100 visitors gather ICE candidates within a second (30 attributed records
// each) and send their payloads 2 s later, which consumes their nonces. One writer kept 568 of
// 3000 records, and 81 visitors kept none; the parallel writers store them before the payloads.
func TestSTUNRecordsKeepUpWithABurst(t *testing.T) {
	rec := &slowRecorder{MemoryRecorder: probe.NewMemoryRecorder()}
	srv, err := New(Config{Instance: "a", Secret: testSecret}, rec)
	if err != nil {
		t.Fatal(err)
	}
	stop, done := make(chan struct{}), make(chan struct{})
	go srv.writeRecords(stop, done)

	var nonces []string
	var consumed sync.WaitGroup
	for v := range 100 {
		n := store.NewID("n")
		rec.AddNonce(n, fmt.Sprintf("visitor-%d", v))
		nonces = append(nonces, n)
		for range 30 {
			srv.record(n, networkOf(v), time.Now(), tx("Binding", ""))
		}
		consumed.Add(1)
		time.AfterFunc(2*time.Second, func() { rec.ConsumeNonce(n); consumed.Done() })
		time.Sleep(10 * time.Millisecond)
	}
	consumed.Wait()
	close(stop)
	<-done

	kept, none := 0, 0
	for _, n := range nonces {
		k := len(rec.ByNonce(n))
		kept += k
		if k == 0 {
			none++
		}
	}
	if kept < 3000*99/100 || none > 0 {
		t.Fatalf("kept %d of 3000 records; %d visitors kept none (dropped %d)", kept, none, srv.Dropped())
	}
}

// The review's harder burst: 100 visitors gather at once and their payloads come 150 ms later,
// before the writers are through the 3000 records (3 ms a write). Records still waiting when
// their nonce closed were refused: 736 of 3000 kept, 75 visitors with none. W3's store is to take
// an observation made before its nonce was consumed for a while after (LateObservationGrace,
// proposed at 10 s, with ProbeNonce resolving the nonce meanwhile). With that rule
// (MemoryRecorder.Grace) every record is kept: the gate passes them, and their times are when the
// requests arrived, not when they were written.
func TestSTUNRecordsMadeBeforeThePayloadAreKept(t *testing.T) {
	mem := probe.NewMemoryRecorder()
	mem.Grace = 10 * time.Second
	rec := &slowRecorder{MemoryRecorder: mem}
	srv, err := New(Config{Instance: "a", Secret: testSecret}, rec)
	if err != nil {
		t.Fatal(err)
	}
	stop, done := make(chan struct{}), make(chan struct{})
	go srv.writeRecords(stop, done)

	var nonces []string
	for v := range 100 {
		n := store.NewID("n")
		rec.AddNonce(n, fmt.Sprintf("visitor-%d", v))
		nonces = append(nonces, n)
		for range 30 {
			srv.record(n, networkOf(v), time.Now(), tx("Binding", ""))
		}
	}
	time.Sleep(150 * time.Millisecond)
	for _, n := range nonces {
		rec.ConsumeNonce(n)
	}
	close(stop)
	<-done

	kept, none := 0, 0
	for _, n := range nonces {
		k := len(rec.ByNonce(n))
		kept += k
		if k == 0 {
			none++
		}
	}
	if kept != 3000 || none > 0 {
		t.Fatalf("kept %d of 3000 records; %d visitors kept none (dropped %d)", kept, none, srv.Dropped())
	}
}
