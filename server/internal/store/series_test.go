package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"
)

func seriesQuery(resolver string) Observation {
	return Observation{Kind: ObservationDNS, Signal: "net.dns.resolver", Data: json.RawMessage(`{"type":"query","resolver":"` + resolver + `"}`)}
}

// seqs returns the seq of every observation stored for a nonce, in order, checking that it is
// the first member of its data.
func seqs(t *testing.T, s *Store, nonce string) []int {
	t.Helper()
	list, err := listJSON[Observation](context.Background(), s.b, nonceKey(nonce, ":obs"))
	if err != nil {
		t.Fatal(err)
	}
	var out []int
	for _, o := range list {
		if !bytes.HasPrefix(o.Data, []byte(`{"seq":`)) {
			t.Errorf("data without seq first: %s", o.Data)
		}
		var d struct {
			Seq  int    `json:"seq"`
			Type string `json:"type"`
		}
		if err := json.Unmarshal(o.Data, &d); err != nil || d.Type == "" {
			t.Errorf("data %s: %v", o.Data, err)
		}
		out = append(out, d.Seq)
	}
	return out
}

// A nonce's series is numbered in the order the store takes its observations, from 1, across
// restarts, and takes observations of at most maxDistinct values (W4's server-probes-2).
func TestNonceSeriesNumbersAndBoundsObservations(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		nonce, _ := s.IssueNonce(ctx, sid)
		record := func(obs Observation, distinct string) error {
			return s.ObserveNonceSeries(ctx, nonce, obs, "dns", distinct, 2)
		}
		fetch := Observation{Kind: ObservationDNS, Data: json.RawMessage(`{"type":"fetch","host":"r.probe.example"}`)}
		for i, step := range []struct {
			obs      Observation
			distinct string
		}{
			{seriesQuery("192.0.2.53"), "192.0.2.0/24"},
			{seriesQuery("198.51.100.7"), "198.51.100.0/24"},
			{fetch, ""}, // a fetch counts toward no network
			{seriesQuery("192.0.2.54"), "192.0.2.0/24"},
		} {
			if err := record(step.obs, step.distinct); err != nil {
				t.Fatalf("observation %d: %v", i+1, err)
			}
		}
		if err := record(seriesQuery("203.0.113.9"), "203.0.113.0/24"); !errors.Is(err, ErrSeriesFull) {
			t.Errorf("a third network: %v", err)
		}
		// A restart: another store over the same backend goes on with the numbering.
		again := New(s.b, s.blobs, s.opt)
		if err := again.ObserveNonceSeries(ctx, nonce, seriesQuery("198.51.100.8"), "dns", "198.51.100.0/24", 2); err != nil {
			t.Fatal(err)
		}
		if got := seqs(t, s, nonce); !slices.Equal(got, []int{1, 2, 3, 4, 5}) {
			t.Errorf("seq = %v", got)
		}
		if d, _ := s.DroppedObservations(ctx, sid); d[ObservationDNS] != 1 {
			t.Errorf("dropped = %v", d)
		}
		withSeq := Observation{Kind: ObservationDNS, Data: json.RawMessage(`{"seq":9,"type":"query"}`)}
		if err := record(withSeq, ""); err == nil {
			t.Error("data that holds seq was taken")
		}
		if err := record(Observation{Kind: ObservationDNS, Data: json.RawMessage(`{}`)}, ""); err == nil {
			t.Error("empty data was taken")
		}
		if err := s.ObserveNonceSeries(ctx, nonce, fetch, "dns", "", MaxSeriesDistinct+1); err == nil {
			t.Error("a bound above MaxSeriesDistinct was taken")
		}

		// The series goes with its session.
		if err := s.DeleteSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		for _, key := range []string{nonceKey(nonce, ":series"), seriesKey(nonce, "dns", "seq"), seriesKey(nonce, "dns", "1"), seriesKey(nonce, "dns", "2")} {
			if keyExists(s.b, key) {
				t.Errorf("%s survived the deletion", key)
			}
		}
	})
}

// Writers that race, as several instances do, never store observations of more than maxDistinct
// values between them, and number them 1 to n without gaps.
func TestNonceSeriesUnderConcurrency(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, _ func(time.Duration)) {
		sid := NewID("s")
		if _, _, err := s.StartSession(ctx, sid); err != nil {
			t.Fatal(err)
		}
		nonce, _ := s.IssueNonce(ctx, sid)
		var wg sync.WaitGroup
		var mu sync.Mutex
		taken, refused := map[string]int{}, 0
		for i := range 40 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				network := fmt.Sprintf("10.0.%d.0/24", i%10) // ten networks, four queries each
				err := s.ObserveNonceSeries(ctx, nonce, seriesQuery(fmt.Sprintf("10.0.%d.1", i%10)), "dns", network, 8)
				mu.Lock()
				defer mu.Unlock()
				switch {
				case err == nil:
					taken[network]++
				case errors.Is(err, ErrSeriesFull):
					refused++
				default:
					t.Errorf("observation %d: %v", i, err)
				}
			}()
		}
		wg.Wait()
		if len(taken) != 8 || refused != 8 {
			t.Errorf("networks taken %v, %d refused", taken, refused)
		}
		got := seqs(t, s, nonce)
		slices.Sort(got)
		want := make([]int, 32)
		for i := range want {
			want[i] = i + 1
		}
		if !slices.Equal(got, want) {
			t.Errorf("seq = %v", got)
		}
	})
}
