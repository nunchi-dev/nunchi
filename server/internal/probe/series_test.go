package probe

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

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
	if err := rec.ObserveNonceSeries(ctx, "n_a", seriesObs("net4"), "dns", "net4", 3); !errors.Is(err, store.ErrSeriesFull) {
		t.Fatalf("a fourth distinct value: %v", err)
	}
	if err := rec.ObserveNonceSeries(ctx, "n_a", seriesObs("fetch"), "dns", "", 3); err != nil { // no distinct value
		t.Fatal(err)
	}
	if err := rec.ObserveNonceSeries(ctx, "n_b", seriesObs("net9"), "dns", "net9", 3); err != nil { // another nonce
		t.Fatal(err)
	}
	rec.ConsumeNonce("n_b")
	if err := rec.ObserveNonceSeries(ctx, "n_b", seriesObs("net9"), "dns", "net9", 3); !errors.Is(err, store.ErrNonceClosed) {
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

// Two DirRecorders over one directory share the numbering and the distinct values, and leave no
// temporary file behind: the advisory lock orders open files, also within one process.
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
			if err := rec.ObserveNonceSeries(context.Background(), nonce, seriesObs(from), "dns", from, 8); err != nil && !errors.Is(err, store.ErrSeriesFull) {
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
	if tmp, _ := filepath.Glob(filepath.Join(root, "series", nonce, "*.tmp*")); len(tmp) != 0 {
		t.Fatalf("temporary files left: %v", tmp)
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

// Both recorders refuse what the evidence store's ObserveNonceSeries refuses (#41), so that a call
// the store would not take fails in the tests too: a fetch without a distinct value still needs
// a maxDistinct of at least 1.
func TestRecordersRefuseWhatTheStoreRefuses(t *testing.T) {
	ctx := context.Background()
	mem := NewMemoryRecorder()
	mem.AddNonce("n_a", "sid")
	dir := &DirRecorder{Root: t.TempDir()}
	dirNonce, err := dir.IssueNonce("sid")
	if err != nil {
		t.Fatal(err)
	}
	ok := json.RawMessage(`{"type":"query"}`)
	for name, c := range map[string]struct {
		series, distinct string
		max              int
		data             json.RawMessage
	}{
		"series name":            {"Dns", "", 8, ok},
		"maxDistinct 0":          {"dns", "", 0, ok},
		"maxDistinct 65":         {"dns", "net", 65, ok},
		"long distinct value":    {"dns", strings.Repeat("x", 257), 8, ok},
		"empty data":             {"dns", "", 8, json.RawMessage(`{}`)},
		"data that is no object": {"dns", "", 8, json.RawMessage(`[1]`)},
		"data with seq":          {"dns", "", 8, json.RawMessage(`{"seq":3,"type":"query"}`)},
	} {
		obs := store.Observation{Kind: KindDNS, Data: c.data}
		for rec, err := range map[string]error{
			"MemoryRecorder": mem.ObserveNonceSeries(ctx, "n_a", obs, c.series, c.distinct, c.max),
			"DirRecorder":    dir.ObserveNonceSeries(ctx, dirNonce, obs, c.series, c.distinct, c.max),
		} {
			if err == nil || errors.Is(err, store.ErrSeriesFull) {
				t.Errorf("%s, %s: err = %v", rec, name, err)
			}
		}
	}
	obs := store.Observation{Kind: KindDNS, Data: ok}
	if err := mem.ObserveNonceSeries(ctx, "n_a", obs, "dns", "", maxSeriesDistinct); err != nil {
		t.Errorf("64 distinct values: %v", err)
	}
	if n := len(mem.ByNonce("n_a")); n != 1 {
		t.Errorf("%d observations stored, want 1", n)
	}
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
	plain, err := NewGate(noSeries{rec}, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if o := plain.RecordInSeries(ctx, "n_a", seriesObs("net1"), Series{Name: "dns"}); o != Failed {
		t.Fatalf("without a SeriesRecorder: %v", o)
	}
}

// noSeries is a store with ProbeNonce and without ObserveNonceSeries.
type noSeries struct{ store.Recorder }

// Review round 5, server-probes-r5-1: the lock is the operating system's advisory lock, so no
// writer takes over another's lock, and a writer waits only as long as its context allows (the
// gate gives every store call a timeout).
func TestDirRecorderSeriesLockHonorsTheContext(t *testing.T) {
	root := t.TempDir()
	d := &DirRecorder{Root: root}
	nonce, err := d.IssueNonce("s_1")
	if err != nil {
		t.Fatal(err)
	}
	release, err := lockFile(context.Background(), filepath.Join(root, "series", nonce, "dns.json.lock"))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	err = d.ObserveNonceSeries(ctx, nonce, seriesObs("net1"), "dns", "net1", 8)
	if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 5*time.Second {
		t.Fatalf("a held lock: %v after %v", err, time.Since(start))
	}
	release()
	if err := d.ObserveNonceSeries(context.Background(), nonce, seriesObs("net1"), "dns", "net1", 8); err != nil {
		t.Fatalf("after the release: %v", err)
	}
}

// writeAtomic replaces a file whole and leaves no temporary file.
func TestWriteAtomic(t *testing.T) {
	path := filepath.Join(t.TempDir(), "a", "state.json")
	for _, content := range []string{`{"n":1}`, `{"n":2,"distinct":["x"]}`} {
		if err := writeAtomic(path, []byte(content)); err != nil {
			t.Fatal(err)
		}
		if b, err := os.ReadFile(path); err != nil || string(b) != content {
			t.Fatalf("file %q, %v; want %q", b, err, content)
		}
	}
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Fatalf("files left: %v", entries)
	}
}

// childEnv names the directory a child process of TestDirRecorderSeriesInSeparateProcesses writes
// to, with the nonce, as "<root>|<nonce>|<child>".
const childEnv = "NUNCHI_PROBE_SERIES_CHILD"

// Two processes, and this one, write one nonce's series through DirRecorders over one directory,
// as the lab's probe containers do.
func TestDirRecorderSeriesInSeparateProcesses(t *testing.T) {
	if v := os.Getenv(childEnv); v != "" {
		parts := strings.SplitN(v, "|", 3)
		d := &DirRecorder{Root: parts[0]}
		for i := range 20 {
			from := fmt.Sprintf("net%s-%d", parts[2], i%6)
			if err := d.ObserveNonceSeries(context.Background(), parts[1], seriesObs(from), "dns", from, 8); err != nil && !errors.Is(err, store.ErrSeriesFull) {
				t.Fatal(err)
			}
		}
		return
	}
	root := t.TempDir()
	d := &DirRecorder{Root: root}
	nonce, err := d.IssueNonce("s_1")
	if err != nil {
		t.Fatal(err)
	}
	var children []*exec.Cmd
	for _, child := range []string{"a", "b"} {
		cmd := exec.Command(os.Args[0], "-test.run=^TestDirRecorderSeriesInSeparateProcesses$", "-test.count=1")
		cmd.Env = append(os.Environ(), childEnv+"="+root+"|"+nonce+"|"+child)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		children = append(children, cmd)
	}
	for i := range 20 {
		from := fmt.Sprintf("netp-%d", i%6)
		if err := d.ObserveNonceSeries(context.Background(), nonce, seriesObs(from), "dns", from, 8); err != nil && !errors.Is(err, store.ErrSeriesFull) {
			t.Fatal(err)
		}
	}
	for _, cmd := range children {
		if err := cmd.Wait(); err != nil {
			t.Fatalf("child: %v", err)
		}
	}
	lines, err := os.ReadFile(filepath.Join(d.SessionDir("s_1"), "network", "dns.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var got []numbered
	for _, line := range splitLines(lines) {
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
	if len(distinct) > 8 || len(got) == 0 {
		t.Fatalf("%d observations from %d values", len(got), len(distinct))
	}
}
