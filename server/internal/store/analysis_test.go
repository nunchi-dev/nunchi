package store

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestFeed(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		digest := "aa"
		for _, sid := range []string{"s_1", "s_2", "s_3"} {
			if err := s.AppendFeed(ctx, FeedItem{SID: sid, Type: FeedSealed, Manifest: &digest}); err != nil {
				t.Fatal(err)
			}
		}
		items, next, err := s.Feed(ctx, "", 2)
		if err != nil || len(items) != 2 || items[0].SID != "s_1" || items[1].Seq <= items[0].Seq || items[0].At.IsZero() {
			t.Fatalf("first page = %+v, %v", items, err)
		}
		items, next, err = s.Feed(ctx, next, 10)
		if err != nil || len(items) != 1 || items[0].SID != "s_3" {
			t.Fatalf("second page = %+v, %v", items, err)
		}
		empty, same, err := s.Feed(ctx, next, 10)
		if err != nil || len(empty) != 0 || same != next {
			t.Fatalf("empty page = %+v, %q (cursor %q), %v", empty, same, next, err)
		}

		advance(24 * time.Hour) // a new UTC day: a new list
		if err := s.AppendFeed(ctx, FeedItem{SID: "s_1", Type: FeedDeleted}); err != nil {
			t.Fatal(err)
		}
		items, next, err = s.Feed(ctx, next, 10)
		if err != nil || len(items) != 1 || items[0].Type != FeedDeleted || items[0].Manifest != nil {
			t.Fatalf("next day = %+v, %v", items, err)
		}
		if all, _, _ := s.Feed(ctx, "", 10); len(all) != 4 {
			t.Errorf("full feed has %d items, want 4", len(all))
		}

		advance(FeedDays * 24 * time.Hour)
		if _, _, err := s.Feed(ctx, next, 10); !errors.Is(err, ErrFeedExpired) {
			t.Errorf("old cursor: %v, want ErrFeedExpired", err)
		}
		if items, _, err := s.Feed(ctx, "", 10); err != nil || len(items) != 0 {
			t.Errorf("expired items still listed: %+v, %v", items, err)
		}
		if _, _, err := s.Feed(ctx, "yesterday", 10); !errors.Is(err, ErrBadCursor) {
			t.Errorf("bad cursor: %v", err)
		}
	})
}

func TestPendingAndAnalysis(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		at := time.Date(2026, 12, 2, 9, 0, 0, 0, time.UTC)
		_ = s.MarkPending(ctx, PendingAnalysis{SID: "s_b", Manifest: "m1", Inputs: "i1", SealedAt: at.Add(time.Second)})
		_ = s.MarkPending(ctx, PendingAnalysis{SID: "s_a", Manifest: "m2", Inputs: "i2", SealedAt: at})
		if p, err := s.PendingAnalyses(ctx); err != nil || len(p) != 2 || p[0].SID != "s_a" || p[1].Manifest != "m1" {
			t.Fatalf("pending = %+v, %v", p, err)
		}
		_ = s.ClearPending(ctx, "s_a")
		if p, _ := s.PendingAnalyses(ctx); len(p) != 1 || p[0].SID != "s_b" {
			t.Errorf("pending after clear = %+v", p)
		}

		a := Analysis{Inputs: "i1", Suite: "derive-v1", Algorithms: map[string]string{"suite": "derive-v1"},
			Files: []AnalysisFile{{Path: "derived/fingerprints.json", SHA256: "ff", Bytes: 2}}, Anomalies: "dd"}
		if err := s.SetAnalysis(ctx, "s_b", a); err != nil {
			t.Fatal(err)
		}
		if got, ok, err := s.Analysis(ctx, "s_b"); err != nil || !ok || got.Files[0].Path != "derived/fingerprints.json" {
			t.Fatalf("Analysis = %+v, %v, %v", got, ok, err)
		}
		if m, _ := s.AnomalySessions(ctx); len(m) != 1 || m[0] != "s_b" {
			t.Errorf("anomaly sessions = %v", m)
		}
		a.Anomalies = ""
		_ = s.SetAnalysis(ctx, "s_b", a)
		if m, _ := s.AnomalySessions(ctx); len(m) != 0 {
			t.Errorf("anomaly sessions after an upload without anomalies = %v", m)
		}
		_ = s.DropAnalysis(ctx, "s_b")
		if _, ok, _ := s.Analysis(ctx, "s_b"); ok {
			t.Error("DropAnalysis kept the analysis")
		}
	})
}

func TestStatsLatest(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		k1 := StatsKey{Fingerprint: "browserFP", MinCount: 10, From: "2026-10-31", To: "2026-11-29"}
		k2 := StatsKey{Fingerprint: "browserFP", MinCount: 10, From: "2026-11-01", To: "2026-11-30"}
		_ = s.PutStats(ctx, k2, []byte(`{"n":2}`))
		_ = s.PutStats(ctx, k1, []byte(`{"n":1}`)) // older window uploaded later
		if k, ok, err := s.LatestStats(ctx, "browserFP", 10); err != nil || !ok || k != k2 {
			t.Errorf("latest = %+v, %v, %v", k, ok, err)
		}
		if doc, ok, _ := s.Stats(ctx, k1); !ok || string(doc) != `{"n":1}` {
			t.Errorf("stats k1 = %s, %v", doc, ok)
		}
		if _, ok, _ := s.LatestStats(ctx, "deviceFP", 10); ok {
			t.Error("latest for an empty fingerprint")
		}
	})
}
