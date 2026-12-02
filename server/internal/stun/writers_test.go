package stun

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// slowClosingRecorder takes 3 ms per write, like a remote store, and refuses nonces a payload has
// consumed, as W3's store does with store.ErrNonceClosed.
type slowClosingRecorder struct {
	*probe.MemoryRecorder
}

func (r *slowClosingRecorder) ObserveNonce(ctx context.Context, nonce string, obs store.Observation) error {
	time.Sleep(3 * time.Millisecond)
	if _, open, _ := r.ProbeNonce(ctx, nonce); !open {
		return errors.New("store: the nonce is unknown, expired or used by a payload")
	}
	return r.MemoryRecorder.ObserveNonce(ctx, nonce, obs)
}

// The review's burst: 100 visitors gather ICE candidates within a second (30 attributed records
// each) and send their payloads 2 s later, which consumes their nonces. One writer kept 568 of
// 3000 records, and 81 visitors kept none; the parallel writers store them before the payloads.
func TestSTUNRecordsKeepUpWithABurst(t *testing.T) {
	rec := &slowClosingRecorder{MemoryRecorder: probe.NewMemoryRecorder()}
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
			srv.record(n, time.Now(), tx("Binding", ""))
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
