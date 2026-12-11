package store

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestListRange(t *testing.T) {
	ctx := context.Background()
	for _, bc := range backends {
		t.Run(bc.name, func(t *testing.T) {
			b, _ := bc.make(t, &clock{t: time.Unix(0, 0)})
			_ = b.Append(ctx, "l", time.Minute, []byte("a"), []byte("b"), []byte("c"))
			for _, c := range []struct {
				start, count int
				want         string
			}{
				{0, 3, "[a b c]"}, {0, 99, "[a b c]"}, {0, 1, "[a]"}, {1, 1, "[b]"}, {1, 2, "[b c]"}, {2, 2, "[c]"},
				{3, 1, "[]"}, {9, 9, "[]"}, {0, 0, "[]"}, {1, 0, "[]"}, {-1, 1, "[a]"}, {0, -1, "[]"},
			} {
				items, n, err := b.ListRange(ctx, "l", c.start, c.count)
				if got := fmt.Sprintf("%s", items); got != c.want || n != 3 || err != nil {
					t.Errorf("ListRange(%d, %d) = %s of %d, %v, want %s", c.start, c.count, got, n, err, c.want)
				}
			}
			if items, n, err := b.ListRange(ctx, "missing", 0, 5); len(items) != 0 || n != 0 || err != nil {
				t.Errorf("a missing list: %q of %d, %v", items, n, err)
			}
			_ = b.Set(ctx, "s", []byte("x"), time.Minute)
			if _, _, err := b.ListRange(ctx, "s", 0, 5); !errors.Is(err, ErrWrongType) {
				t.Errorf("ListRange of a string: %v, want ErrWrongType", err)
			}
			items, _, _ := b.ListRange(ctx, "l", 0, 1)
			items[0][0] = 'X'
			if again, _, _ := b.ListRange(ctx, "l", 0, 1); string(again[0]) != "a" {
				t.Error("ListRange hands out the list's own bytes")
			}
		})
	}
}

// feedReadingAll is Feed as it was: it reads the day lists in full. What Feed answers is defined
// by it.
func feedReadingAll(ctx context.Context, s *Store, cursor string, limit int) ([]FeedItem, string, error) {
	high, err := s.feedCount(ctx)
	if err != nil {
		return nil, "", err
	}
	start, err := s.StateEpoch(ctx)
	if err != nil {
		return nil, "", err
	}
	epoch := start.UnixNano()
	today := feedDay(s.now())
	oldest := today.AddDate(0, 0, -(FeedDays - 1))
	day, after := oldest, int64(0)
	if cursor != "" {
		d, seq, of, err := parseFeedCursor(cursor)
		if err != nil {
			return nil, "", err
		}
		if d.Before(oldest) || of != epoch || seq > high {
			return nil, "", ErrFeedExpired
		}
		day, after = d, seq
	}
	if start := day.AddDate(0, 0, -1); !start.Before(oldest) {
		day = start
	}
	type found struct {
		item FeedItem
		day  time.Time
	}
	var items []found
	full := false
	for ; !day.After(today.AddDate(0, 0, 1)); day = day.AddDate(0, 0, 1) {
		list, err := listJSON[FeedItem](ctx, s.b, feedKey(day))
		if err != nil {
			return nil, "", err
		}
		for _, it := range list {
			if it.Seq > after && it.Seq <= high {
				items = append(items, found{it, day})
			}
		}
		if full {
			break
		}
		full = limit > 0 && len(items) >= limit
	}
	slices.SortFunc(items, func(a, b found) int { return cmp.Compare(a.item.Seq, b.item.Seq) })
	if limit > 0 && len(items) > limit {
		items = items[:limit]
	}
	if len(items) == 0 {
		return nil, feedCursor(today, after, epoch), nil
	}
	out := make([]FeedItem, len(items))
	for i, f := range items {
		out[i] = f.item
	}
	last := items[len(items)-1]
	if last.day.After(today) {
		last.day = today
	}
	return out, feedCursor(last.day, last.item.Seq, epoch), nil
}

// processes returns stores that share one backend and whose clocks differ by up to skew.
func processes(b Backend, clk *clock, rng *rand.Rand, n int, skew time.Duration) []*Store {
	out := make([]*Store, n)
	for i := range out {
		off := time.Duration(rng.Int64N(2*int64(skew)+1)) - skew
		out[i] = New(b, NewMemoryBlobs(), Options{Now: func() time.Time { return clk.Now().Add(off) }})
	}
	return out
}

// Feed answers what it answered when it read every list in full, whatever was appended when, by
// processes with different clocks, and whatever cursor of any process it is asked after.
func TestFeedAnswersAsWhenItReadEverything(t *testing.T) {
	ctx := context.Background()
	for _, bc := range backends {
		t.Run(bc.name, func(t *testing.T) {
			histories, steps := 60, 80
			if bc.name == "redis" { // the same code over slower lists
				histories, steps = 4, 60
			}
			pages, expired := 0, 0
			for seed := range uint64(histories) {
				rng := rand.New(rand.NewPCG(seed, 81))
				clk := &clock{t: time.Date(2026, 12, 2, 22, 0, 0, 0, time.UTC)}
				b, advance := bc.make(t, clk)
				stores := processes(b, clk, rng, 1+rng.IntN(3), []time.Duration{0, time.Second, 3 * time.Hour}[rng.IntN(3)])
				cursors := []string{"", "yesterday", "20261202.1.zz"}
				for range steps {
					s := stores[rng.IntN(len(stores))]
					switch rng.IntN(10) {
					case 0, 1, 2:
						for range rng.IntN([]int{3, 12, 60}[rng.IntN(3)]) {
							w := stores[rng.IntN(len(stores))]
							if err := w.AppendFeed(ctx, FeedItem{SID: NewID("s"), Type: FeedSealed, Contributes: rng.IntN(2) == 0}); err != nil {
								t.Fatal(err)
							}
						}
					case 3:
						steps := []time.Duration{time.Second, 20 * time.Minute, 2 * time.Hour, 24 * time.Hour, 5 * 24 * time.Hour, 33 * 24 * time.Hour}
						advance(steps[rng.IntN(len(steps))])
					case 4:
						if rng.IntN(20) == 0 { // the state is lost
							keys := []string{feedSeqKey, stateEpochKey}
							for day := range 80 {
								keys = append(keys, feedKey(feedDay(clk.Now()).AddDate(0, 0, 2-day)))
							}
							if err := b.Del(ctx, keys...); err != nil {
								t.Fatal(err)
							}
						}
					default:
						cursor := cursors[rng.IntN(len(cursors))]
						if rng.IntN(2) == 0 { // mostly a recent one, as of a reader that follows
							cursor = cursors[len(cursors)-1]
						}
						limit := []int{0, 1, 2, 3, 7, 25, 1000}[rng.IntN(7)]
						want, wantNext, wantErr := feedReadingAll(ctx, s, cursor, limit)
						got, next, err := s.Feed(ctx, cursor, limit)
						if !reflect.DeepEqual(got, want) || next != wantNext || fmt.Sprint(err) != fmt.Sprint(wantErr) {
							t.Fatalf("history %d: after %q at most %d:\n%+v, %q, %v\nwant\n%+v, %q, %v", seed, cursor, limit, got, next, err, want, wantNext, wantErr)
						}
						switch {
						case errors.Is(err, ErrFeedExpired):
							expired++
						case err == nil:
							if len(got) > 0 {
								pages++
							}
							cursors = append(cursors, next)
						}
					}
				}
			}
			if pages < histories || expired == 0 {
				t.Errorf("the histories hold only %d pages and %d cursors that expired", pages, expired)
			}
		})
	}
}

// meteredBackend counts what is read of the lists, and calls a function before each read.
type meteredBackend struct {
	Backend
	calls, items int
	before       func()
}

func (b *meteredBackend) List(ctx context.Context, key string) ([][]byte, error) {
	items, err := b.Backend.List(ctx, key)
	b.calls, b.items = b.calls+1, b.items+len(items)
	return items, err
}

func (b *meteredBackend) ListRange(ctx context.Context, key string, start, count int) ([][]byte, int, error) {
	if b.before != nil {
		b.before()
	}
	items, n, err := b.Backend.ListRange(ctx, key, start, count)
	b.calls, b.items = b.calls+1, b.items+len(items)
	return items, n, err
}

// What a page of the feed costs depends on what it holds, not on how much was appended before: a
// visitor's one seal does not have the server read two days of seals (analysis-worker-flow-4).
func TestFeedReadsOnlyWhatIsNew(t *testing.T) {
	ctx := context.Background()
	for _, bc := range backends {
		for _, writers := range []int{1, 3} { // with three, the numbers of a list have gaps
			t.Run(fmt.Sprintf("%s, %d processes", bc.name, writers), func(t *testing.T) {
				clk := &clock{t: time.Date(2026, 12, 2, 23, 30, 0, 0, time.UTC)}
				inner, _ := bc.make(t, clk)
				b := &meteredBackend{Backend: inner}
				stores := processes(b, clk, rand.New(rand.NewPCG(uint64(writers), 1)), writers, time.Duration(writers-1)*time.Hour)
				s := stores[0]
				appendItems := func(n int) {
					for i := range n {
						if err := stores[i%len(stores)].AppendFeed(ctx, FeedItem{SID: "s_x", Type: FeedSealed}); err != nil {
							t.Fatal(err)
						}
					}
				}
				appendItems(4000)
				_, _, _ = s.Feed(ctx, "", 1) // the state has an epoch
				read := func(cursor string, limit, want, atMost int) string {
					t.Helper()
					b.calls, b.items = 0, 0
					items, next, err := s.Feed(ctx, cursor, limit)
					if err != nil || len(items) != want {
						t.Fatalf("%d items, want %d: %v", len(items), want, err)
					}
					calls := 40 // the first page looks at every day, and gaps have to be searched
					if writers == 1 && cursor != "" {
						calls = 8
					}
					if b.items > atMost || b.calls > min(calls, atMost) {
						t.Errorf("a page of %d items reads %d, in %d calls", want, b.items, b.calls)
					}
					return next
				}
				search := 40 // three lists: their ends, and where in them the cursor is
				cursor := read("", 1000, 1000, 2000+search)
				for range 3 {
					cursor = read(cursor, 1000, 1000, 2000+search)
				}
				cursor = read(cursor, 1000, 0, 0)
				appendItems(1)
				cursor = read(cursor, 1000, 1, 1+search)
				cursor = read(cursor, 1000, 0, 0)
				appendItems(7)
				cursor = read(cursor, 5, 5, 10+search)
				cursor = read(cursor, 5, 2, 4+search)
				read(cursor, 5, 0, 0)
			})
		}
	}
}

// Items that other processes append while a page is read, under the day their clocks show, are in
// a later page: none is passed over and none comes twice.
func TestFeedWhileOthersAppend(t *testing.T) {
	ctx := context.Background()
	for seed := range uint64(40) {
		rng := rand.New(rand.NewPCG(seed, 7))
		clk := &clock{t: time.Date(2026, 12, 2, 23, 0, 0, 0, time.UTC)}
		b := &meteredBackend{Backend: NewMemoryBackend(clk.Now)}
		stores := processes(b, clk, rng, 3, 2*time.Hour)
		total := 0
		add := func() {
			if err := stores[1+rng.IntN(2)].AppendFeed(ctx, FeedItem{SID: "s_x", Type: FeedSealed}); err != nil {
				t.Fatal(err)
			}
			total++
		}
		for range 30 {
			add()
		}
		b.before = func() {
			for total < 400 && rng.IntN(2) == 0 {
				add()
				clk.Advance(time.Duration(rng.IntN(60)) * time.Second)
			}
		}
		cursor, last := "", int64(0)
		for empty, pages := 0, 0; empty < 2; pages++ {
			if pages > 5000 {
				t.Fatalf("seed %d: the reader is stuck after item %d of %d", seed, last, total)
			}
			items, next, err := stores[0].Feed(ctx, cursor, 1+rng.IntN(20))
			if err != nil {
				t.Fatal(err)
			}
			for _, it := range items {
				if it.Seq != last+1 {
					t.Fatalf("seed %d: item %d comes after item %d", seed, it.Seq, last)
				}
				last = it.Seq
			}
			cursor = next
			if empty++; len(items) > 0 || last < 400 {
				empty = 0
			}
			if len(items) == 0 && total < 400 {
				add()
			}
		}
		if last != int64(total) {
			t.Errorf("seed %d: the reader saw %d of %d items", seed, last, total)
		}
	}
}

// heldBackend holds the writes of the pending list until it is told to let them go.
type heldBackend struct {
	Backend
	arrived chan string
	release chan struct{}
}

func (b *heldBackend) SetFields(ctx context.Context, key string, ttl time.Duration, fields map[string][]byte) error {
	for _, v := range fields {
		var p PendingAnalysis
		if json.Unmarshal(v, &p) == nil {
			b.arrived <- p.SID
		}
	}
	<-b.release
	return b.Backend.SetFields(ctx, key, ttl, fields)
}

// follower reads the pending list as a client with a cursor does.
func follower(t *testing.T, s *Store) func() []string {
	var after *PendingAnalysis
	return func() []string {
		t.Helper()
		list, err := s.PendingAnalyses(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		var sids []string
		for _, p := range list {
			if after == nil || after.Before(p) {
				sids = append(sids, p.SID)
				after = &p
			}
		}
		return sids
	}
}

// An entry of the pending list appears behind every entry that could be read before it, even when
// the clock stands still or is set back (analysis-worker-flow-2).
func TestPendingEntriesComeInOrder(t *testing.T) {
	ctx := context.Background()
	eachBackend(t, func(t *testing.T, s *Store, advance func(time.Duration)) {
		read := follower(t, s)
		for i, sid := range []string{"s_m", "s_c", "s_z", "s_a", "s_m"} {
			switch i {
			case 2:
				advance(time.Millisecond)
			case 3:
				advance(-time.Hour)
			}
			past := time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC)
			if err := s.MarkPending(ctx, PendingAnalysis{SID: sid, SealedAt: past}); err != nil {
				t.Fatal(err)
			}
			if got := read(); !slices.Equal(got, []string{sid}) {
				t.Errorf("after %s was marked the cursor leads to %v", sid, got)
			}
		}
		list, _ := s.PendingAnalyses(ctx)
		if len(list) != 4 || list[0].SID != "s_c" || list[3].SID != "s_m" {
			t.Errorf("pending = %+v", list)
		}
	})
}

// An entry is written before the next one gets its time, so that the next cannot be read first.
func TestPendingEntriesAreWrittenInOrder(t *testing.T) {
	ctx := context.Background()
	b := &heldBackend{Backend: NewMemoryBackend(time.Now), arrived: make(chan string, 2), release: make(chan struct{})}
	s := New(b, NewMemoryBlobs(), Options{})
	var wg sync.WaitGroup
	mark := func(sid string) {
		wg.Go(func() {
			if err := s.MarkPending(ctx, PendingAnalysis{SID: sid}); err != nil {
				t.Error(err)
			}
		})
	}
	mark("s_1")
	if sid := <-b.arrived; sid != "s_1" {
		t.Fatalf("%s is written", sid)
	}
	mark("s_2")
	select {
	case sid := <-b.arrived:
		t.Errorf("%s is written while s_1 still is", sid)
	case <-time.After(50 * time.Millisecond):
	}
	close(b.release)
	wg.Wait()
	list, err := s.PendingAnalyses(ctx)
	if err != nil || len(list) != 2 || list[0].SID != "s_1" || !list[0].SealedAt.Before(list[1].SealedAt) {
		t.Errorf("pending = %+v, %v", list, err)
	}
}

func TestPendingEntriesOfManyVisitorsAtOnce(t *testing.T) {
	ctx := context.Background()
	s := New(NewMemoryBackend(time.Now), NewMemoryBlobs(), Options{})
	const visitors, each = 16, 40
	var wg sync.WaitGroup
	for range visitors {
		wg.Go(func() {
			for range each {
				if err := s.MarkPending(ctx, PendingAnalysis{SID: NewID("s")}); err != nil {
					t.Error(err)
				}
			}
		})
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	read, seen := follower(t, s), 0
	for ended := false; !ended; {
		select {
		case <-done:
			ended = true
		default:
		}
		seen += len(read())
	}
	if seen != visitors*each {
		t.Errorf("a reader that follows the list saw %d of %d entries", seen, visitors*each)
	}
}
