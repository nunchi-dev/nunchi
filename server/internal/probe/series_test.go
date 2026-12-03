package probe

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

func TestWithSeq(t *testing.T) {
	for in, want := range map[string]string{
		`{}`:                `{"seq":7}`,
		`{"type":"query"}`:  `{"seq":7,"type":"query"}`,
		`{"a":{"b":[1,2]}}`: `{"seq":7,"a":{"b":[1,2]}}`,
	} {
		got, err := withSeq(7, json.RawMessage(in))
		if err != nil || string(got) != want {
			t.Errorf("withSeq(%s) = %s, %v; want %s", in, got, err, want)
		}
	}
	for _, in := range []string{``, `[]`, `"x"`, `1`} {
		if _, err := withSeq(1, json.RawMessage(in)); err == nil {
			t.Errorf("withSeq(%q) took a value that is no object", in)
		}
	}
}

// seriesObs is a "dns" observation whose data names its sender.
func seriesObs(from string) store.Observation {
	return store.Observation{Kind: KindDNS, Data: json.RawMessage(`{"from":"` + from + `"}`)}
}

type numbered struct {
	Seq  int    `json:"seq"`
	From string `json:"from"`
}

func numberedOf(t *testing.T, obs []store.Observation) []numbered {
	t.Helper()
	out := make([]numbered, len(obs))
	for i, o := range obs {
		if err := json.Unmarshal(o.Data, &out[i]); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

// checkSeries checks that the observations of a series carry the places 1..n, each once.
func checkSeries(t *testing.T, got []numbered) {
	t.Helper()
	seqs := make([]int, len(got))
	for i, n := range got {
		seqs[i] = n.Seq
	}
	slices.Sort(seqs)
	for i, s := range seqs {
		if s != i+1 {
			t.Fatalf("places %v, want 1..%d", seqs, len(seqs))
		}
	}
}

// MemoryRecorder numbers a series as the evidence store does: in the order it takes the
// observations, only those it takes, and with at most maxDistinct distinct values.
func TestMemoryRecorderSeries(t *testing.T) {
	ctx := context.Background()
	rec := NewMemoryRecorder()
	rec.AddNonce("n_a", "sid")
	rec.AddNonce("n_b", "sid")
	for _, from := range []string{"net1", "net2", "net1", "net3"} {
		if err := rec.ObserveNonceSeries(ctx, "n_a", seriesObs(from), "dns", from, 3); err != nil {
			t.Fatal(err)
		}
	}
	if err := rec.ObserveNonceSeries(ctx, "n_a", seriesObs("net4"), "dns", "net4", 3); !errors.Is(err, ErrSeriesFull) {
		t.Fatalf("a fourth distinct value: %v", err)
	}
	if err := rec.ObserveNonceSeries(ctx, "n_a", seriesObs("fetch"), "dns", "", 3); err != nil { // no distinct value
		t.Fatal(err)
	}
	if err := rec.ObserveNonceSeries(ctx, "n_b", seriesObs("net9"), "dns", "net9", 3); err != nil { // another nonce
		t.Fatal(err)
	}
	rec.ConsumeNonce("n_b")
	if err := rec.ObserveNonceSeries(ctx, "n_b", seriesObs("net9"), "dns", "net9", 3); !errors.Is(err, errNonceClosed) {
		t.Fatalf("a consumed nonce: %v", err)
	}
	got := numberedOf(t, rec.ByNonce("n_a"))
	want := []numbered{{1, "net1"}, {2, "net2"}, {3, "net1"}, {4, "net3"}, {5, "fetch"}}
	if !slices.Equal(got, want) {
		t.Fatalf("series %+v, want %+v", got, want)
	}
	if got := numberedOf(t, rec.ByNonce("n_b")); !slices.Equal(got, []numbered{{1, "net9"}}) {
		t.Fatalf("other nonce %+v", got)
	}
}

// Writers at once still get one place each, and no more distinct values than allowed.
func TestMemoryRecorderSeriesConcurrently(t *testing.T) {
	rec := NewMemoryRecorder()
	rec.AddNonce("n_a", "sid")
	var wg sync.WaitGroup
	for i := range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			from := fmt.Sprintf("net%d", i%16)
			_ = rec.ObserveNonceSeries(context.Background(), "n_a", seriesObs(from), "dns", from, 8)
		}()
	}
	wg.Wait()
	got := numberedOf(t, rec.ByNonce("n_a"))
	checkSeries(t, got)
	distinct := map[string]bool{}
	for _, n := range got {
		distinct[n.From] = true
	}
	if len(distinct) != 8 || len(got) != 32 {
		t.Fatalf("%d observations from %d values, want 32 from 8", len(got), len(distinct))
	}
}

// Two DirRecorders over one directory stand for two probe processes of the lab: they share the
// numbering and the distinct values, and leave no lock behind.
func TestDirRecorderSeriesAcrossProcesses(t *testing.T) {
	root := t.TempDir()
	a, b := &DirRecorder{Root: root}, &DirRecorder{Root: root}
	nonce, err := a.IssueNonce("s_1")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	errs := make(chan error, 40)
	for i := range 40 {
		rec := a
		if i%2 == 1 {
			rec = b
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			from := fmt.Sprintf("net%d", i%10)
			if err := rec.ObserveNonceSeries(context.Background(), nonce, seriesObs(from), "dns", from, 8); err != nil && !errors.Is(err, ErrSeriesFull) {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	lines, err := os.ReadFile(filepath.Join(a.SessionDir("s_1"), "network", "dns.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var got []numbered
	for line := range slices.Values(splitLines(lines)) {
		var obs store.Observation
		if err := json.Unmarshal(line, &obs); err != nil {
			t.Fatal(err)
		}
		got = append(got, numberedOf(t, []store.Observation{obs})...)
	}
	checkSeries(t, got)
	distinct := map[string]bool{}
	for _, n := range got {
		distinct[n.From] = true
	}
	if len(distinct) != 8 || len(got) != 32 {
		t.Fatalf("%d observations from %d values, want 32 from 8", len(got), len(distinct))
	}
	if locks, _ := filepath.Glob(filepath.Join(root, "series", nonce, "*.lock")); len(locks) != 0 {
		t.Fatalf("locks left: %v", locks)
	}
}

func splitLines(b []byte) [][]byte {
	var out [][]byte
	for len(b) > 0 {
		i := slices.Index(b, '\n')
		if i < 0 {
			return append(out, b)
		}
		out = append(out, b[:i])
		b = b[i+1:]
	}
	return out
}

// The gate hands an observation of a series to ObserveNonceSeries after its own checks, counts a
// value too many as a refusal, and fails without a SeriesRecorder.
func TestGateRecordsInSeries(t *testing.T) {
	ctx := context.Background()
	rec := NewMemoryRecorder()
	rec.AddNonce("n_a", "sid")
	cfg := GateConfig{Module: "m", Budget: Budget{8, 1 << 20}, Session: Budget{1 << 20, 1 << 30}}
	g, err := NewGate(rec, cfg)
	if err != nil {
		t.Fatal(err)
	}
	s := Series{Name: "dns", Distinct: "net1", MaxDistinct: 1}
	if o := g.RecordInSeries(ctx, "n_a", seriesObs("net1"), s); o != Recorded {
		t.Fatalf("first: %v", o)
	}
	s.Distinct = "net2"
	if o := g.RecordInSeries(ctx, "n_a", seriesObs("net2"), s); o != Refused || g.Dropped() != 1 {
		t.Fatalf("a second network: %v, dropped %d", o, g.Dropped())
	}
	if o := g.RecordOutcome(ctx, "n_a", seriesObs("plain")); o != Recorded {
		t.Fatalf("outside the series: %v", o)
	}
	if got := numberedOf(t, rec.ByNonce("n_a")); got[0].Seq != 1 || got[1].Seq != 0 {
		t.Fatalf("records %+v", got)
	}
	plain, err := NewGate(noSeries{rec, rec}, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if o := plain.RecordInSeries(ctx, "n_a", seriesObs("net1"), Series{Name: "dns"}); o != Failed {
		t.Fatalf("without a SeriesRecorder: %v", o)
	}
}

// noSeries is a store with ProbeNonce and without ObserveNonceSeries.
type noSeries struct {
	store.Recorder
	ProbeNoncer
}
