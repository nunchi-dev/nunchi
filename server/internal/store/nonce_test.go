package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

// Regression tests for the probe evidence of a page that sends no payload (review round 2,
// contracts-bundle-r2-1): the server closes the nonce when its probe window ends, so the
// observations are sealed inside the shortest retention. With them: observations that arrive
// just after their nonce closed, the reseal queue, the observation budgets, and an observation
// written while its session is deleted.

func observedAt(at time.Time, resolver string) Observation {
	o := dnsObservation(resolver)
	o.At = at
	return o
}

// sizedObservation returns an observation whose data is exactly n bytes.
func sizedObservation(n int) Observation {
	return Observation{Kind: ObservationDNS, Data: json.RawMessage(`{"x":"` + strings.Repeat("a", n-len(`{"x":""}`)) + `"}`)}
}

// sizedRecord returns an observation whose record, as the bundle writes it for nonce ("" for a
// session observation), has n bytes: the unit of the observation budgets.
func sizedRecord(t *testing.T, s *Store, nonce string, n int) Observation {
	t.Helper()
	obs := Observation{Kind: ObservationDNS, At: s.now().UTC(), Nonce: nonce, Data: json.RawMessage(`{"x":""}`)}
	size, err := recordSize(obs)
	if err != nil || int(size) > n {
		t.Fatalf("a record of %d bytes: the smallest has %d (%v)", n, size, err)
	}
	obs.Nonce = "" // ObserveNonce sets it
	obs.Data = json.RawMessage(`{"x":"` + strings.Repeat("a", n-int(size)) + `"}`)
	return obs
}

// keyExists reports whether the backend holds anything under key, whatever its kind.
func keyExists(b Backend, key string) bool {
	_, ok, err := b.Get(context.Background(), key)
	return ok || err != nil // a list, set or hash answers ErrWrongType
}

// A page fires its probes and never sends its payload (no JavaScript, a refused or blocked
// payload, a closed tab). Its nonce is held open for the payload only until the probe window and
// its grace are over; then the server closes it and its observations are sealable. A nonce
// that no probe recorded for is left alone.
func TestProbedNonceClosesWhenItsWindowEnds(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		probed, _ := s.IssueNonce(ctx, sid)
		idle, _ := s.IssueNonce(ctx, sid)
		advance(time.Minute)
		if err := s.ObserveNonce(ctx, probed, dnsObservation("192.0.2.53")); err != nil {
			t.Fatal(err)
		}
		advance(ProbeWindow - time.Minute + LateObservationGrace - time.Second) // one second before the close
		if obs, held, err := s.SealableObservations(ctx, sid); err != nil || len(obs) != 0 || !slices.Equal(held, []string{probed}) {
			t.Fatalf("before the window and its grace are over: %+v held %v, %v", obs, held, err)
		}
		if _, ok, _ := s.NonceSession(ctx, probed); !ok {
			t.Fatal("the nonce closed before its window and grace were over")
		}
		advance(time.Second)
		obs, held, err := s.SealableObservations(ctx, sid)
		if err != nil || len(held) != 0 || len(obs) != 1 || obs[0].Nonce != probed {
			t.Fatalf("after the window: %+v held %v, %v", obs, held, err)
		}
		st, ok, _ := s.NonceState(ctx, probed)
		if !ok || !st.Closed || st.Open() || st.UsedBy != "" || st.SID != sid || !st.ClosedAt.Equal(s.now()) {
			t.Errorf("state of the closed nonce = %+v, %v", st, ok)
		}
		if _, ok, _ := s.NonceSession(ctx, probed); ok {
			t.Error("a closed nonce still resolves to its session")
		}
		if err := s.ObserveNonce(ctx, probed, dnsObservation("203.0.113.66")); !errors.Is(err, ErrNonceClosed) {
			t.Errorf("observation under a closed nonce: %v", err)
		}
		pid := "0192f4a1-7b3c-7e2d-9a10-00000000000a"
		if c, err := s.ClaimPayload(ctx, sid, pid, probed, true); err != nil || c != NonceUnknown {
			t.Errorf("payload with a closed nonce: %v, %v; want %v", c, err, NonceUnknown)
		}
		if keyExists(s.b, sessKey(sid, ":payload:"+pid)) {
			t.Error("the refused payload left a claim")
		}
		// No probe recorded for this one: its page may still send its payload.
		if c, err := s.ClaimPayload(ctx, sid, pid, idle, true); err != nil || c != Claimed {
			t.Errorf("payload with a nonce that took no observation: %v, %v", c, err)
		}
		// Sealing again changes nothing.
		if again, held, err := s.SealableObservations(ctx, sid); err != nil || len(held) != 0 || len(again) != 1 {
			t.Errorf("second read: %+v held %v, %v", again, held, err)
		}
	})
}

// A payload that comes after the window finds the nonce closed whether or not a reseal ran in
// between: the claim closes it. A payload that used the nonce in time keeps it, also for a retry
// after the window.
func TestClaimClosesAProbedNonceAfterItsWindow(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		late, _ := s.IssueNonce(ctx, sid)
		inTime, _ := s.IssueNonce(ctx, sid)
		retried, _ := s.IssueNonce(ctx, sid)
		for _, n := range []string{late, inTime, retried} {
			if err := s.ObserveNonce(ctx, n, dnsObservation("192.0.2.53")); err != nil {
				t.Fatal(err)
			}
		}
		p1, p2, p3 := "0192f4a1-7b3c-7e2d-9a10-0000000000b1", "0192f4a1-7b3c-7e2d-9a10-0000000000b2", "0192f4a1-7b3c-7e2d-9a10-0000000000b3"
		// p3 claims its nonce in time; storing it fails and the claim is released.
		if c, err := s.ClaimPayload(ctx, sid, p3, retried, true); err != nil || c != Claimed {
			t.Fatalf("first attempt: %v, %v", c, err)
		}
		if err := s.ReleasePayload(ctx, sid, p3); err != nil {
			t.Fatal(err)
		}
		advance(ProbeWindow + LateObservationGrace - time.Second)
		if c, err := s.ClaimPayload(ctx, sid, p2, inTime, true); err != nil || c != Claimed {
			t.Errorf("payload one second before the close: %v, %v", c, err)
		}
		advance(time.Second)
		if c, err := s.ClaimPayload(ctx, sid, p1, late, true); err != nil || c != NonceUnknown {
			t.Errorf("payload after the window: %v, %v; want %v", c, err, NonceUnknown)
		}
		if st, _, _ := s.NonceState(ctx, late); !st.Closed || st.UsedBy != "" {
			t.Errorf("the refused claim did not close the nonce: %+v", st)
		}
		if c, err := s.ClaimPayload(ctx, sid, p1, late, true); err != nil || c != NonceUnknown {
			t.Errorf("second payload with the closed nonce: %v, %v", c, err)
		}
		if c, err := s.ClaimPayload(ctx, sid, p3, retried, true); err != nil || c != Claimed {
			t.Errorf("retry of the payload that holds the nonce: %v, %v", c, err)
		}
		if c, err := s.ClaimPayload(ctx, sid, p1, retried, true); err != nil || c != NonceReused {
			t.Errorf("another payload with a used nonce: %v, %v", c, err)
		}
		if obs, held, err := s.SealableObservations(ctx, sid); err != nil || len(held) != 0 || len(obs) != 3 {
			t.Errorf("sealable: %d observations, held %v, %v", len(obs), held, err)
		}
	})
}

// Probe modules write through queues: an observation that a probe received before its nonce's
// payload may reach the store just after it. It is evidence of the page and is taken, within
// the grace. What a probe received after the payload is not: anyone may have read the nonce
// in the bundle.
func TestObservationReceivedBeforeItsNonceClosed(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		nonce, _ := s.IssueNonce(ctx, sid)
		advance(2 * time.Second)
		storePayload(t, s, sid, "0192f4a1-7b3c-7e2d-9a10-0000000000c1", nonce)
		used := s.now()
		if st, _, _ := s.NonceState(ctx, nonce); !st.ClosedAt.Equal(used) || st.Closed {
			t.Fatalf("state of the used nonce = %+v", st)
		}
		advance(3 * time.Second)
		if err := s.ObserveNonce(ctx, nonce, observedAt(used.Add(-time.Second), "192.0.2.53")); err != nil {
			t.Fatalf("received before the payload, written after it: %v", err)
		}
		for name, at := range map[string]time.Time{
			"received with the payload":  used,
			"received after the payload": used.Add(time.Second),
			"no receive time":            {},
		} {
			if err := s.ObserveNonce(ctx, nonce, observedAt(at, "203.0.113.66")); !errors.Is(err, ErrNonceClosed) {
				t.Errorf("%s: %v", name, err)
			}
		}
		if obs, _, err := s.SealableObservations(ctx, sid); err != nil || len(obs) != 1 || !strings.Contains(string(obs[0].Data), "192.0.2.53") {
			t.Errorf("sealable = %+v, %v", obs, err)
		}
		advance(LateObservationGrace)
		if err := s.ObserveNonce(ctx, nonce, observedAt(used.Add(-time.Second), "192.0.2.54")); !errors.Is(err, ErrNonceClosed) {
			t.Errorf("after the grace: %v", err)
		}

		// An open nonce: what a probe received inside the window may arrive within the grace.
		open, _ := s.IssueNonce(ctx, sid)
		end := s.now().Add(ProbeWindow)
		advance(ProbeWindow + LateObservationGrace - time.Second)
		if err := s.ObserveNonce(ctx, open, observedAt(end.Add(-time.Second), "192.0.2.53")); err != nil {
			t.Errorf("received inside the window, written inside the grace: %v", err)
		}
		if err := s.ObserveNonce(ctx, open, observedAt(end, "192.0.2.53")); !errors.Is(err, ErrNonceClosed) {
			t.Errorf("received when the window ended: %v", err)
		}
		if err := s.ObserveNonce(ctx, open, dnsObservation("192.0.2.53")); !errors.Is(err, ErrNonceClosed) {
			t.Errorf("received after the window: %v", err)
		}
		advance(time.Second)
		if err := s.ObserveNonce(ctx, open, observedAt(end.Add(-time.Second), "192.0.2.53")); !errors.Is(err, ErrNonceClosed) {
			t.Errorf("written after the grace: %v", err)
		}
	})
}

// ObserveNonce files the session for a reseal at the moment its observations become sealable;
// SweepReseals hands it out once that minute is over, and again while the reseal fails.
func TestResealsAreScheduled(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s") // the clock reads 09:00:00
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		nonce, _ := s.IssueNonce(ctx, sid)
		if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); err != nil {
			t.Fatal(err) // sealable at 09:10:10, filed in the minute of 09:10:20
		}
		var got []string
		sweep := func() (int, error) {
			got = nil
			return s.SweepReseals(ctx, func(_ context.Context, sid string) error {
				got = append(got, sid)
				return nil
			})
		}
		advance(10*time.Minute + 59*time.Second)
		if n, err := sweep(); n != 0 || err != nil || got != nil {
			t.Fatalf("09:10:59: resealed %v (%d, %v) before the minute was over", got, n, err)
		}
		advance(time.Second)
		if n, err := sweep(); n != 1 || err != nil || !slices.Equal(got, []string{sid}) {
			t.Fatalf("09:11:00: resealed %v (%d, %v)", got, n, err)
		}
		if n, err := sweep(); n != 0 || err != nil {
			t.Errorf("resealed twice: %v (%d, %v)", got, n, err)
		}

		// A reseal that fails stays filed, and holds no later minute back for good.
		other := NewID("s")
		if err := s.ScheduleReseal(ctx, other, s.now()); err != nil { // the minute of 09:11:10
			t.Fatal(err)
		}
		if err := s.ScheduleReseal(ctx, sid, s.now().Add(2*time.Minute)); err != nil { // of 09:13:10
			t.Fatal(err)
		}
		advance(time.Minute)
		down := errors.New("blob store down")
		if n, err := s.SweepReseals(ctx, func(context.Context, string) error { return down }); n != 0 || !errors.Is(err, down) {
			t.Fatalf("failing reseal: %d, %v", n, err)
		}
		advance(2 * time.Minute)
		if n, err := sweep(); n != 2 || err != nil || !slices.Equal(got, []string{other, sid}) {
			t.Fatalf("09:14:00: resealed %v (%d, %v)", got, n, err)
		}
		if n, err := sweep(); n != 0 || err != nil {
			t.Errorf("resealed again: %v (%d, %v)", got, n, err)
		}

		// An observation that arrives just after its nonce's payload gets its own reseal.
		late, _ := s.IssueNonce(ctx, sid)
		storePayload(t, s, sid, "0192f4a1-7b3c-7e2d-9a10-0000000000d1", late) // used at 09:14:00
		used := s.now()
		advance(2 * time.Second)
		if err := s.ObserveNonce(ctx, late, observedAt(used.Add(-time.Second), "192.0.2.53")); err != nil {
			t.Fatal(err)
		}
		advance(58 * time.Second)
		if n, err := sweep(); n != 1 || err != nil || !slices.Equal(got, []string{sid}) {
			t.Errorf("09:15:00: resealed %v (%d, %v)", got, n, err)
		}
	})
}

// One nonce and one session take a bounded amount of observations, and a refused observation
// uses up nothing.
func TestObservationByteBudgets(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		fill := func(nonce string, sizes ...int) {
			t.Helper()
			for i, size := range sizes {
				if err := s.ObserveNonce(ctx, nonce, sizedRecord(t, s, nonce, size)); err != nil {
					t.Fatalf("observation %d of %d bytes: %v", i+1, size, err)
				}
			}
		}
		full := make([]int, MaxNonceObservationBytes/MaxObservationBytes)
		for i := range full {
			full[i] = MaxObservationBytes
		}
		first, _ := s.IssueNonce(ctx, sid)
		fill(first, full[1:]...)
		fill(first, MaxObservationBytes-600) // 600 bytes of the nonce's budget are left
		if err := s.ObserveNonce(ctx, first, sizedRecord(t, s, first, 1024)); !errors.Is(err, ErrNonceFull) {
			t.Errorf("past the nonce's byte budget: %v", err)
		}
		fill(first, 300) // the refused observation used up nothing
		if err := s.ObserveNonce(ctx, first, sizedRecord(t, s, first, 400)); !errors.Is(err, ErrNonceFull) {
			t.Errorf("past the nonce's byte budget again: %v", err)
		}
		for range MaxSessionObservationBytes/MaxNonceObservationBytes - 1 {
			n, _ := s.IssueNonce(ctx, sid)
			fill(n, full...)
		}
		last, _ := s.IssueNonce(ctx, sid) // 300 bytes of the session's budget are left
		if err := s.ObserveNonce(ctx, last, sizedRecord(t, s, last, 1024)); !errors.Is(err, ErrSessionFull) {
			t.Errorf("past the session's byte budget: %v", err)
		}
		fill(last, 200)
		if err := s.ObserveSession(ctx, sid, sizedRecord(t, s, "", 150)); !errors.Is(err, ErrSessionFull) {
			t.Errorf("session observation past the session's byte budget: %v", err)
		}
		if err := s.ObserveSession(ctx, sid, sizedRecord(t, s, "", MaxObservationBytes+1)); !errors.Is(err, ErrSessionFull) {
			t.Errorf("an oversized session observation: %v", err)
		}
		// Each refusal is counted, for as long as the session lives.
		if dropped, err := s.DroppedObservations(ctx, sid); err != nil || len(dropped) != 1 || dropped[ObservationDNS] != 5 {
			t.Errorf("dropped = %v, %v; want 5 dns observations", dropped, err)
		}
		// Another session is not affected.
		otherSID := NewID("s")
		other, _ := s.IssueNonce(ctx, otherSID)
		fill(other, 1024)
	})
}

func TestSessionObservationCountBudget(t *testing.T) {
	ctx := context.Background()
	clk := &clock{t: time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)}
	s := New(NewMemoryBackend(clk.Now), NewMemoryBlobs(), Options{Now: clk.Now})
	sid := NewID("s")
	startSessions(t, s, sid)
	for range MaxSessionObservations / MaxNonceObservations {
		nonce, _ := s.IssueNonce(ctx, sid)
		for i := range MaxNonceObservations {
			if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); err != nil {
				t.Fatalf("observation %d: %v", i+1, err)
			}
		}
		if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); !errors.Is(err, ErrNonceFull) && !errors.Is(err, ErrSessionFull) {
			t.Fatalf("past the nonce's count: %v", err)
		}
	}
	nonce, _ := s.IssueNonce(ctx, sid)
	if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); !errors.Is(err, ErrSessionFull) {
		t.Errorf("past the session's count: %v", err)
	}
	if err := s.ObserveSession(ctx, sid, dnsObservation("192.0.2.53")); !errors.Is(err, ErrSessionFull) {
		t.Errorf("session observation past the session's count: %v", err)
	}
}

// DeleteSession may run between ObserveNonce's check and its write. Whatever the order, nothing
// of the deleted session stays: the write finds its nonce gone and removes what it wrote.
func TestObservationWrittenDuringDeletionRemovesItself(t *testing.T) {
	ctx := context.Background()
	eachFaultyBackend(t, func(t *testing.T, s *Store, fb *faultyBackend) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		nonce, _ := s.IssueNonce(ctx, sid)
		if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.53")); err != nil {
			t.Fatal(err)
		}
		fb.beforeAppend(nonceKey(nonce, ":obs"), func() {
			if err := s.DeleteSession(ctx, sid); err != nil {
				t.Error(err)
			}
		})
		if err := s.ObserveNonce(ctx, nonce, dnsObservation("192.0.2.54")); !errors.Is(err, ErrNonceClosed) {
			t.Errorf("observation written during the deletion: %v, want ErrNonceClosed", err)
		}
		for _, key := range []string{
			nonceKey(nonce, ""), nonceKey(nonce, ":obs"), nonceKey(nonce, ":obscount"), nonceKey(nonce, ":obsbytes"), nonceKey(nonce, ":use"),
			sessKey(sid, ""), sessKey(sid, ":nonces"), sessKey(sid, ":obs"), sessKey(sid, ":obscount"), sessKey(sid, ":obsbytes"),
		} {
			if keyExists(fb.Backend, key) {
				t.Errorf("%s survived the deletion", key)
			}
		}
	})
}

func TestSessionNotes(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid := NewID("s")
		if notes, err := s.SessionNotes(ctx, sid); err != nil || len(notes) != 0 {
			t.Fatalf("notes of a new session = %v, %v", notes, err)
		}
		if err := s.SetSessionNotes(ctx, sid, map[string]string{"a": "1", "b": "2"}); err != nil {
			t.Fatal(err)
		}
		if err := s.SetSessionNotes(ctx, sid, map[string]string{"b": "3"}); err != nil {
			t.Fatal(err)
		}
		if notes, err := s.SessionNotes(ctx, sid); err != nil || len(notes) != 2 || notes["a"] != "1" || notes["b"] != "3" {
			t.Errorf("notes = %v, %v", notes, err)
		}
		if err := s.DeleteSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		if notes, _ := s.SessionNotes(ctx, sid); len(notes) != 0 {
			t.Errorf("notes survived the deletion: %v", notes)
		}
	})
}

// A request that names a nonce reads it through SettleNonce, which closes a probed nonce whose
// window ended exactly as a payload's claim or a reseal would, so every reader agrees.
func TestSettleNonce(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		probed, _ := s.IssueNonce(ctx, sid)
		idle, _ := s.IssueNonce(ctx, sid)
		if err := s.ObserveNonce(ctx, probed, dnsObservation("192.0.2.53")); err != nil {
			t.Fatal(err)
		}
		advance(ProbeWindow + LateObservationGrace - time.Second)
		if st, ok, err := s.SettleNonce(ctx, probed); err != nil || !ok || !st.Open() {
			t.Fatalf("inside the window and its grace = %+v, %v, %v", st, ok, err)
		}
		advance(time.Second)
		if st, ok, err := s.SettleNonce(ctx, probed); err != nil || !ok || !st.Closed || st.SID != sid {
			t.Errorf("after the window = %+v, %v, %v", st, ok, err)
		}
		if st, _, _ := s.NonceState(ctx, probed); !st.Closed {
			t.Errorf("the close was not written: %+v", st)
		}
		if st, ok, err := s.SettleNonce(ctx, idle); err != nil || !ok || !st.Open() {
			t.Errorf("a nonce without observations = %+v, %v, %v", st, ok, err)
		}
		if _, ok, err := s.SettleNonce(ctx, "n_never_issued_0001"); err != nil || ok {
			t.Errorf("an unknown nonce = %v, %v", ok, err)
		}
		// A nonce that a payload used is settled already.
		used, _ := s.IssueNonce(ctx, sid)
		storePayload(t, s, sid, "0192f4a1-7b3c-7e2d-9a10-00000000000b", used)
		if st, ok, err := s.SettleNonce(ctx, used); err != nil || !ok || st.Closed || st.UsedBy == "" {
			t.Errorf("a used nonce = %+v, %v, %v", st, ok, err)
		}
	})
}
