package store

import (
	"context"
	"encoding/json"
	"os"
	"slices"
	"testing"
	"time"
)

func TestDeleteSession(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid, other := "s_deleted_0001", "s_kept_000001"
		for _, id := range []string{sid, other} {
			if _, _, err := s.StartSession(ctx, id); err != nil {
				t.Fatal(err)
			}
		}
		token, _ := s.IssueToken(ctx, sid)
		nonce, _ := s.IssueNonce(ctx, sid)
		_ = s.ObserveNonce(ctx, nonce, Observation{Kind: "dns", Data: json.RawMessage(`{"q":1}`)})
		if c, err := s.ClaimPayload(ctx, sid, "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b", nonce, true); err != nil || c != Claimed {
			t.Fatalf("claim = %v, %v", c, err)
		}
		_ = s.CommitSegment(ctx, sid, Segment{PayloadID: "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b", PlanID: "p_plan_0001", Nonce: nonce})
		_ = s.SetFollowUpNonce(ctx, sid, "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b", "n_follow_up_01")
		_ = s.SavePlan(ctx, PlanRecord{PlanID: "p_plan_0001", SID: sid})
		_ = s.SavePlan(ctx, PlanRecord{PlanID: "p_plan_0002", SID: sid}) // issued, never used by a payload
		for _, c := range []string{"c_exclusive_01", "c_shared_0001"} {
			_ = s.OpenConn(ctx, Conn{ID: c, Transport: "tcp"})
			_ = s.BindConn(ctx, c, sid)
		}
		_ = s.BindConn(ctx, "c_shared_0001", other)
		_ = s.BindBrowser(ctx, sid, "b_browser_01")
		_ = s.UpdateBrowser(ctx, "b_browser_01", "env", "T1", map[string]SignalState{
			"env.navigator": {SID: sid}, "env.screen": {SID: other},
		})
		_ = s.SetContribution(ctx, sid, true)
		_ = s.SetBundle(ctx, sid, "aa")
		_ = s.SetAnalysis(ctx, sid, Analysis{Inputs: "i", Anomalies: "dd"})
		_ = s.MarkPending(ctx, PendingAnalysis{SID: sid})
		_ = s.ScheduleRetention(ctx, sid, s.now().Add(time.Hour))
		_ = s.ObserveSession(ctx, sid, Observation{Kind: "first-party", Data: json.RawMessage(`{"firstPartyId":"v_1"}`)})
		_ = s.SetSessionNotes(ctx, sid, map[string]string{"visitor": "v_1"})
		_ = s.ObserveSession(ctx, sid, sizedObservation(MaxObservationBytes+1)) // refused and counted
		_, _ = s.AddCapture(ctx, "c_exclusive_01", CaptureSYN, "application/octet-stream", []byte{1}, nil)
		_ = s.ObserveConn(ctx, "c_exclusive_01", Observation{Kind: ObservationRTT, Data: json.RawMessage(`{"rttUs":1}`)})
		budgets := []string{nonceKey(nonce, ":obscount"), nonceKey(nonce, ":obsbytes"), sessKey(sid, ":obscount"), sessKey(sid, ":obsbytes"),
			sessKey(sid, ":dropped-kinds"), sessKey(sid, ":dropped:"+ObservationDNS)}
		for _, suffix := range []string{":capcount", ":capbytes", ":obscount", ":obsbytes"} {
			budgets = append(budgets, connKey("c_exclusive_01", suffix))
		}
		for _, key := range budgets {
			if !keyExists(s.b, key) {
				t.Fatalf("%s was not written", key)
			}
		}

		if err := s.DeleteSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		gone := map[string]func() bool{
			"notes": func() bool { n, _ := s.SessionNotes(ctx, sid); return len(n) == 0 },
			"observation budgets": func() bool {
				return !slices.ContainsFunc(budgets, func(key string) bool { return keyExists(s.b, key) })
			},
			"nonce records": func() bool {
				return !keyExists(s.b, nonceKey(nonce, "")) && !keyExists(s.b, nonceKey(nonce, ":use")) && !keyExists(s.b, nonceKey(nonce, ":obs"))
			},
			"session":  func() bool { _, ok, _ := s.Session(ctx, sid); return !ok },
			"token":    func() bool { _, ok, _ := s.TokenSession(ctx, token); return !ok },
			"nonce":    func() bool { _, ok, _ := s.NonceSession(ctx, nonce); return !ok },
			"segments": func() bool { segs, _ := s.Segments(ctx, sid); return len(segs) == 0 },
			"plans": func() bool {
				_, a, _ := s.Plan(ctx, "p_plan_0001")
				_, b, _ := s.Plan(ctx, "p_plan_0002")
				return !a && !b
			},
			"follow-up nonce": func() bool { _, ok, _ := s.FollowUpNonce(ctx, sid, "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"); return !ok },
			"exclusive conn":  func() bool { _, ok, _ := s.ConnRecord(ctx, "c_exclusive_01"); return !ok },
			"bundle":          func() bool { _, ok, _ := s.BundleOf(ctx, sid); return !ok },
			"analysis":        func() bool { _, ok, _ := s.Analysis(ctx, sid); return !ok },
			"contribution":    func() bool { c, _ := s.Contribution(ctx, sid); return !c },
			"retention":       func() bool { _, ok, _ := s.RetainUntil(ctx, sid); return !ok },
			"pending":         func() bool { p, _ := s.PendingAnalyses(ctx); return len(p) == 0 },
			"anomaly index":   func() bool { m, _ := s.AnomalySessions(ctx); return len(m) == 0 },
			"live bundles":    func() bool { m, _ := s.LiveBundles(ctx); return !slices.Contains(m, sid) },
			"observations":    func() bool { o, _ := s.SessionObservations(ctx, sid); return len(o) == 0 },
		}
		for name, check := range gone {
			if !check() {
				t.Errorf("%s survived the deletion", name)
			}
		}
		// What another session uses stays.
		if rec, ok, _ := s.ConnRecord(ctx, "c_shared_0001"); !ok || slices.Contains(rec.Sessions, sid) || !slices.Contains(rec.Sessions, other) {
			t.Errorf("shared connection = %+v, %v", rec, ok)
		}
		if st, ok, _ := s.Browser(ctx, "b_browser_01"); !ok || len(st.Signals) != 1 || st.Signals["env.screen"].SID != other {
			t.Errorf("browser state = %+v, %v", st, ok)
		}
		if _, ok, _ := s.Session(ctx, other); !ok {
			t.Error("the other session was deleted")
		}
	})
}

func TestRetentionBuckets(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		now := s.now() // 09:00
		_ = s.ScheduleRetention(ctx, "s_soon_000001", now.Add(30*time.Minute))
		_ = s.ScheduleRetention(ctx, "s_later_00001", now.Add(2*time.Hour))
		_ = s.ScheduleRetention(ctx, "s_overdue_001", now.Add(-time.Hour)) // filed in the current hour
		due, err := s.DueRetentions(ctx)
		if err != nil || len(due) != 1 || !due[0].Hour.Equal(now) {
			t.Fatalf("due at 09:00 = %+v, %v", due, err)
		}
		slices.Sort(due[0].SIDs)
		if !slices.Equal(due[0].SIDs, []string{"s_overdue_001", "s_soon_000001"}) {
			t.Errorf("09:00 bucket = %v", due[0].SIDs)
		}
		if until, ok, _ := s.RetainUntil(ctx, "s_soon_000001"); !ok || !until.Equal(now.Add(30*time.Minute)) {
			t.Errorf("RetainUntil = %v, %v", until, ok)
		}
		advance(3 * time.Hour)
		due, _ = s.DueRetentions(ctx)
		if len(due) != 2 || !due[1].Hour.Equal(now.Add(2*time.Hour)) {
			t.Fatalf("due at 12:00 = %+v", due)
		}
		for _, b := range due {
			_ = s.FinishRetentionHour(ctx, b.Hour)
		}
		if due, _ = s.DueRetentions(ctx); len(due) != 0 {
			t.Errorf("swept buckets returned again: %+v", due)
		}
	})
}

func TestBlobWalkAndDelete(t *testing.T) {
	ctx := context.Background()
	at := time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)
	mem := NewMemoryBlobs()
	mem.Now = func() time.Time { return at }
	fsBlobs, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for name, b := range map[string]Blobs{"memory": mem, "fs": fsBlobs} {
		d, _ := b.Put(ctx, []byte("content"))
		if name == "fs" { // age the file, then store it again: the time is refreshed
			old := time.Now().Add(-48 * time.Hour)
			_ = os.Chtimes(fsBlobs.path(d), old, old)
		} else {
			at = at.Add(time.Hour)
		}
		_, _ = b.Put(ctx, []byte("content"))
		var seen []time.Time
		_ = b.Walk(ctx, func(digest string, storedAt time.Time) error {
			if digest == d {
				seen = append(seen, storedAt)
			}
			return nil
		})
		if len(seen) != 1 || (name == "fs" && time.Since(seen[0]) > time.Hour) || (name == "memory" && !seen[0].Equal(at)) {
			t.Errorf("%s: stored-at after a second Put = %v", name, seen)
		}
		if err := b.Delete(ctx, d); err != nil {
			t.Fatal(err)
		}
		if ok, _ := b.Has(ctx, d); ok {
			t.Errorf("%s: blob survived Delete", name)
		}
		if err := b.Delete(ctx, d); err != nil {
			t.Errorf("%s: deleting a missing blob = %v", name, err)
		}
	}
}
