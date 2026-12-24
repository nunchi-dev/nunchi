package store

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// State of the analysis hand-off and the operator endpoints (docs/proposals/W3-contract.md §4,
// "Analysis hand-off and operator API").

// AnalysisFile is a document of the analysis worker that is sealed into the bundle.
type AnalysisFile struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Bytes  int64  `json:"bytes"`
}

// Analysis is the analysis worker's result for a session: the documents to seal, the digest of the
// inputs they were computed from, and the unsealed index parts.
type Analysis struct {
	Inputs     string            `json:"inputs"`
	Suite      string            `json:"suite"`
	Algorithms map[string]string `json:"algorithms"`
	Files      []AnalysisFile    `json:"files"`
	// Uniqueness and Anomalies are the digests (in Blobs) of index/uniqueness.json and
	// index/anomalies.json, empty when the upload had no such part.
	Uniqueness string    `json:"uniqueness,omitempty"`
	Anomalies  string    `json:"anomalies,omitempty"`
	UploadedAt time.Time `json:"uploadedAt"`
}

const (
	pendingKey         = "analysis:pending"
	anomalySessionsKey = "analysis:anomaly-sessions"
	feedSeqKey         = "feed:{feed}:seq" // {feed}: one Redis Cluster slot with the day lists
)

// SetAnalysis stores a session's analysis for as long as its bundle is kept.
func (s *Store) SetAnalysis(ctx context.Context, sid string, a Analysis) error {
	if err := s.b.Set(ctx, sessKey(sid, ":analysis"), mustJSON(a), s.opt.RetainTTL); err != nil {
		return err
	}
	if a.Anomalies != "" {
		return s.b.AddMembers(ctx, anomalySessionsKey, 0, sid)
	}
	return s.b.RemoveMembers(ctx, anomalySessionsKey, sid)
}

// Analysis returns a session's stored analysis.
func (s *Store) Analysis(ctx context.Context, sid string) (Analysis, bool, error) {
	return getJSON[Analysis](ctx, s.b, sessKey(sid, ":analysis"))
}

// DropAnalysis deletes a session's analysis, for example when its inputs changed.
func (s *Store) DropAnalysis(ctx context.Context, sid string) error {
	if err := s.b.Del(ctx, sessKey(sid, ":analysis")); err != nil {
		return err
	}
	return s.b.RemoveMembers(ctx, anomalySessionsKey, sid)
}

// AnomalySessions lists the sessions whose analysis holds anomaly items. A listed session whose
// analysis expired is removed with ForgetAnomalySession.
func (s *Store) AnomalySessions(ctx context.Context) ([]string, error) {
	return s.b.Members(ctx, anomalySessionsKey)
}

// ForgetAnomalySession removes a session from the anomaly index.
func (s *Store) ForgetAnomalySession(ctx context.Context, sid string) error {
	return s.b.RemoveMembers(ctx, anomalySessionsKey, sid)
}

// PendingAnalysis is a session whose sealed bundle waits for the analysis worker. MarkPending sets
// SealedAt. Network is an opaque tag of the network that started the session, or "" for none: the
// same for the sessions of one network, so that the worker can take the networks in turn. Whoever
// marks the session makes it, and it must say nothing of the network itself.
type PendingAnalysis struct {
	SID      string    `json:"sid"`
	Manifest string    `json:"manifest"`
	Inputs   string    `json:"inputs"`
	SealedAt time.Time `json:"sealedAt"`
	Network  string    `json:"network,omitempty"`
}

// Before reports whether p comes before q in the pending list: oldest seal first, then by session.
func (p PendingAnalysis) Before(q PendingAnalysis) bool { return comparePending(p, q) < 0 }

func comparePending(a, b PendingAnalysis) int {
	return cmp.Or(a.SealedAt.Compare(b.SealedAt), strings.Compare(a.SID, b.SID))
}

// sealTimes gives the entries of the pending list their times: last is the latest one.
type sealTimes struct {
	mu   sync.Mutex
	last time.Time
}

// MarkPending records that a session's bundle, sealed now, needs analysis.
//
// The list is read with a cursor that names the last entry read, by its time. So an entry gets a
// time later than every one before it, and is written before the next gets its own: whoever read
// an entry could read every one before it, and no entry appears behind a cursor. This holds for
// one process. One whose clock is behind another's may put an entry behind a cursor that has read
// the other's; a reader finds it when it reads the list from the start again.
func (s *Store) MarkPending(ctx context.Context, p PendingAnalysis) error {
	s.seals.mu.Lock()
	defer s.seals.mu.Unlock()
	if now := s.now(); now.After(s.seals.last) {
		s.seals.last = now
	} else { // the same tick of the clock, or one that was set back
		s.seals.last = s.seals.last.Add(1)
	}
	p.SealedAt = s.seals.last
	return s.b.SetFields(ctx, pendingKey, 0, map[string][]byte{p.SID: mustJSON(p)})
}

// ClearPending removes a session from the pending list.
func (s *Store) ClearPending(ctx context.Context, sid string) error {
	return s.b.DelFields(ctx, pendingKey, sid)
}

// PendingAnalyses returns the pending sessions, oldest seal first.
func (s *Store) PendingAnalyses(ctx context.Context) ([]PendingAnalysis, error) {
	fields, err := s.b.Fields(ctx, pendingKey)
	if err != nil {
		return nil, err
	}
	out := make([]PendingAnalysis, 0, len(fields))
	for _, v := range fields {
		var p PendingAnalysis
		if json.Unmarshal(v, &p) == nil {
			out = append(out, p)
		}
	}
	slices.SortFunc(out, comparePending)
	return out, nil
}

// Feed item types.
const (
	FeedSealed       = "sealed"
	FeedContribution = "contribution"
	FeedDeleted      = "deleted"
)

// FeedItem is one entry of the bundle feed: a seal, a change of the research contribution, or a
// deletion (Manifest null, a tombstone).
type FeedItem struct {
	Seq         int64     `json:"seq,omitempty"` // set by AppendFeed; never zero in the feed
	SID         string    `json:"sid"`
	Type        string    `json:"type"`
	Manifest    *string   `json:"manifest"`
	Contributes bool      `json:"contributes"`
	At          time.Time `json:"at"`
}

// FeedDays is how many UTC days the feed keeps: the longest retention (30 days) plus a margin.
const FeedDays = 32

var (
	// ErrFeedExpired reports a cursor older than the feed's history, or one from before the
	// backend's state was lost (StateEpoch): the feed numbers its items from 1 again then.
	ErrFeedExpired = errors.New("store: the feed cursor is older than the kept history")
	// ErrBadCursor reports a malformed feed cursor.
	ErrBadCursor = errors.New("store: malformed feed cursor")
)

func feedKey(day time.Time) string { return "feed:{feed}:" + day.Format("20060102") }

func feedDay(t time.Time) time.Time { return t.UTC().Truncate(24 * time.Hour) }

// AppendFeed appends an item to the feed and assigns its sequence number. Items are kept in one list
// per UTC day.
//
// The feed is for whoever follows the research dataset (the analysis worker's index), so it names
// only the sessions whose visitor opted in, now or before (ContributionState): a session's items
// begin with its opt-in, and end with its opt-out or its deletion. Callers leave out the seals and
// deletions of the other sessions, most of them, which no reader needs. A reader that builds its
// index from the start misses none of the contributed sessions that way, and the feed holds only
// a few items for each session that counts against what its network keeps, at most about two
// shares of it, as the feed's 32 days can span two of the share's 30-day windows (see the table of
// keys in doc.go). The number is taken and the item appended in one atomic backend step, so processes
// sharing a backend append in sequence order; Feed orders by sequence number in any case.
func (s *Store) AppendFeed(ctx context.Context, item FeedItem) error {
	now := s.now()
	if item.At.IsZero() {
		item.At = now
	}
	item.At, item.Seq = item.At.UTC(), 0
	_, err := s.b.IncrAppend(ctx, feedSeqKey, feedKey(feedDay(now)), FeedDays*24*time.Hour, mustJSON(item))
	return err
}

// Feed returns up to limit items after cursor ("" starts at the oldest kept day) and the cursor
// that continues after them, in sequence order. Cursors are opaque to clients. A cursor names the
// epoch of the state that gave it, so one from before a restart or a flush that lost the state is
// answered ErrFeedExpired instead of hiding the new items, whose numbers are lower.
//
// An item lands in the list of the day its writer's clock shows. Reading starts a day before the
// cursor's day and ends a day after today, so clock skew between processes near midnight cannot
// put an item behind a cursor that has passed it.
//
// The lists are read one after the other while other processes append, so a page ends at the
// count read before them: every item up to it is in its list by then (AppendFeed numbers and
// appends in one step), and an item numbered later, which may land in a list already read, comes
// with a later page instead of being passed over.
//
// A reader that follows the feed asks again and again, and one network may append a hundred
// thousand items in a few hours. So a page costs what is new: when nothing is, no list is read,
// and of each list only the items that the page can hold (feedAfter).
func (s *Store) Feed(ctx context.Context, cursor string, limit int) ([]FeedItem, string, error) {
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
	if after == high {
		return nil, feedCursor(today, after, epoch), nil
	}
	if start := day.AddDate(0, 0, -1); !start.Before(oldest) {
		day = start
	}
	type found struct {
		item FeedItem
		day  time.Time
	}
	var items []found
	// Days are read in order. Once the page is full, one more day is read: an item a process
	// with a skewed clock filed under the next day may still sort into the page. Later days only
	// hold later items.
	full := false
	for ; !day.After(today.AddDate(0, 0, 1)); day = day.AddDate(0, 0, 1) {
		list, err := s.feedAfter(ctx, feedKey(day), after, limit)
		if err != nil {
			return nil, "", err
		}
		for _, it := range list {
			if it.Seq <= high {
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

// feedAfter returns the items of one list of the feed that are numbered after a number, the first
// limit of them when limit > 0. The numbers of a list ascend, so it searches for the first.
func (s *Store) feedAfter(ctx context.Context, key string, after int64, limit int) ([]FeedItem, error) {
	read := func(start, count int) ([]FeedItem, int, error) {
		raw, length, err := s.b.ListRange(ctx, key, start, count)
		if err != nil {
			return nil, 0, err
		}
		items := make([]FeedItem, len(raw))
		for i, data := range raw {
			if err := json.Unmarshal(data, &items[i]); err != nil {
				return nil, 0, fmt.Errorf("store: decode %s: %w", key, err)
			}
		}
		return items, length, nil
	}
	first, n, err := read(0, 1)
	if err != nil || len(first) == 0 {
		return nil, err
	}
	start := 0
	if first[0].Seq <= after {
		last, _, err := read(n-1, 1)
		if err != nil || len(last) == 0 || last[0].Seq <= after {
			return nil, err
		}
		// The item to find is after the first one and no later than the last. From one item to the
		// next the number grows by one or more, so it is also no later than as many items after the
		// first as its number is greater, and no earlier than as many before the last: as a rule,
		// one place is left.
		lo := max(1, int64(n)-(last[0].Seq-after))
		hi := min(int64(n)-1, after-first[0].Seq+1)
		for lo < hi {
			mid := (lo + hi) / 2
			item, _, err := read(int(mid), 1)
			if err != nil || len(item) == 0 {
				return nil, err
			}
			if item[0].Seq > after {
				hi = mid
			} else {
				lo = mid + 1
			}
		}
		start = int(hi)
	}
	count := n - start
	if limit > 0 {
		count = min(count, limit)
	}
	items, _, err := read(start, count)
	return items, err
}

// feedCount returns how many items the feed has numbered.
func (s *Store) feedCount(ctx context.Context) (int64, error) {
	v, ok, err := s.b.Get(ctx, feedSeqKey)
	if err != nil || !ok {
		return 0, err
	}
	n, err := strconv.ParseInt(string(v), 10, 64)
	if err != nil {
		return 0, fmt.Errorf("store: the feed count %q: %w", v, err)
	}
	return n, nil
}

// feedCursor is a place in the feed: a day, the number of the last item read, and the epoch of the
// state that numbered it.
func feedCursor(day time.Time, seq, epoch int64) string {
	return day.Format("20060102") + "." + strconv.FormatInt(seq, 10) + "." + strconv.FormatInt(epoch, 36)
}

func parseFeedCursor(c string) (day time.Time, seq, epoch int64, err error) {
	parts := strings.Split(c, ".")
	if len(parts) != 3 {
		return time.Time{}, 0, 0, fmt.Errorf("%w: %q", ErrBadCursor, c)
	}
	day, derr := time.Parse("20060102", parts[0])
	seq, serr := strconv.ParseInt(parts[1], 10, 64)
	epoch, eerr := strconv.ParseInt(parts[2], 36, 64)
	if derr != nil || serr != nil || eerr != nil || seq < 0 {
		return time.Time{}, 0, 0, fmt.Errorf("%w: %q", ErrBadCursor, c)
	}
	return day, seq, epoch, nil
}

// StatsKey identifies a statistics document: a precomputed window for one fingerprint and
// k-anonymity threshold.
type StatsKey struct {
	Fingerprint string `json:"fingerprint"`
	MinCount    int    `json:"minCount"`
	From        string `json:"from"`
	To          string `json:"to"`
}

func statsDocKey(k StatsKey) string {
	return "stats:doc:" + part(k.Fingerprint) + ":" + strconv.Itoa(k.MinCount) + ":" + part(k.From) + ":" + part(k.To)
}

func statsLatestKey(fingerprint string, minCount int) string {
	return "stats:latest:" + part(fingerprint) + ":" + strconv.Itoa(minCount)
}

// PutStats stores a statistics document. It becomes the latest for its fingerprint and minCount
// unless a stored window ends later (From and To are ISO dates, which compare as text).
func (s *Store) PutStats(ctx context.Context, k StatsKey, doc []byte) error {
	if err := s.b.Set(ctx, statsDocKey(k), doc, s.opt.StateTTL); err != nil {
		return err
	}
	cur, ok, err := getJSON[StatsKey](ctx, s.b, statsLatestKey(k.Fingerprint, k.MinCount))
	if err != nil {
		return err
	}
	if ok && cmp.Or(strings.Compare(cur.To, k.To), strings.Compare(cur.From, k.From)) > 0 {
		return nil
	}
	return s.b.Set(ctx, statsLatestKey(k.Fingerprint, k.MinCount), mustJSON(k), s.opt.StateTTL)
}

// Stats returns a stored statistics document.
func (s *Store) Stats(ctx context.Context, k StatsKey) ([]byte, bool, error) {
	return s.b.Get(ctx, statsDocKey(k))
}

// LatestStats returns the key of the latest stored window for a fingerprint and minCount.
func (s *Store) LatestStats(ctx context.Context, fingerprint string, minCount int) (StatsKey, bool, error) {
	return getJSON[StatsKey](ctx, s.b, statsLatestKey(fingerprint, minCount))
}
