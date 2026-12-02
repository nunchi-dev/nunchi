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
	feedSeqKey         = "feed:seq"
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

// PendingAnalysis is a session whose sealed bundle waits for the analysis worker.
type PendingAnalysis struct {
	SID      string    `json:"sid"`
	Manifest string    `json:"manifest"`
	Inputs   string    `json:"inputs"`
	SealedAt time.Time `json:"sealedAt"`
}

// MarkPending records that a session's bundle needs analysis.
func (s *Store) MarkPending(ctx context.Context, p PendingAnalysis) error {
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
	slices.SortFunc(out, func(a, b PendingAnalysis) int {
		return cmp.Or(a.SealedAt.Compare(b.SealedAt), strings.Compare(a.SID, b.SID))
	})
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
	Seq         int64     `json:"seq"`
	SID         string    `json:"sid"`
	Type        string    `json:"type"`
	Manifest    *string   `json:"manifest"`
	Contributes bool      `json:"contributes"`
	At          time.Time `json:"at"`
}

// FeedDays is how many UTC days the feed keeps: the longest retention (30 days) plus a margin.
const FeedDays = 32

var (
	// ErrFeedExpired reports a cursor older than the feed's history.
	ErrFeedExpired = errors.New("store: the feed cursor is older than the kept history")
	// ErrBadCursor reports a malformed feed cursor.
	ErrBadCursor = errors.New("store: malformed feed cursor")
)

func feedKey(day time.Time) string { return "feed:" + day.Format("20060102") }

func feedDay(t time.Time) time.Time { return t.UTC().Truncate(24 * time.Hour) }

// AppendFeed appends an item to the feed and assigns its sequence number. Items are kept in one list
// per UTC day. Appends and reads are serialised within this process, so the list order follows the
// sequence. Several processes on one Redis may interleave items near the same instant.
func (s *Store) AppendFeed(ctx context.Context, item FeedItem) error {
	s.feedMu.Lock()
	defer s.feedMu.Unlock()
	seq, err := s.b.Incr(ctx, feedSeqKey, 0)
	if err != nil {
		return err
	}
	item.Seq = seq
	now := s.now()
	if item.At.IsZero() {
		item.At = now
	}
	item.At = item.At.UTC()
	return s.b.Append(ctx, feedKey(feedDay(now)), FeedDays*24*time.Hour, mustJSON(item))
}

// Feed returns up to limit items after cursor ("" starts at the oldest kept day) and the cursor
// that continues after them. Cursors are opaque to clients.
func (s *Store) Feed(ctx context.Context, cursor string, limit int) ([]FeedItem, string, error) {
	s.feedMu.Lock()
	defer s.feedMu.Unlock()
	today := feedDay(s.now())
	oldest := today.AddDate(0, 0, -(FeedDays - 1))
	day, after := oldest, int64(0)
	if cursor != "" {
		d, seq, err := parseFeedCursor(cursor)
		if err != nil {
			return nil, "", err
		}
		if d.Before(oldest) {
			return nil, "", ErrFeedExpired
		}
		day, after = d, seq
	}
	var out []FeedItem
	for ; !day.After(today); day = day.AddDate(0, 0, 1) {
		items, err := listJSON[FeedItem](ctx, s.b, feedKey(day))
		if err != nil {
			return nil, "", err
		}
		for _, it := range items {
			if it.Seq <= after {
				continue
			}
			if len(out) == limit {
				return out, feedCursor(day, out[len(out)-1].Seq), nil
			}
			out = append(out, it)
		}
	}
	if len(out) > 0 {
		after = out[len(out)-1].Seq
	}
	return out, feedCursor(today, after), nil
}

func feedCursor(day time.Time, seq int64) string {
	return day.Format("20060102") + "." + strconv.FormatInt(seq, 10)
}

func parseFeedCursor(c string) (time.Time, int64, error) {
	d, n, ok := strings.Cut(c, ".")
	day, err := time.Parse("20060102", d)
	seq, serr := strconv.ParseInt(n, 10, 64)
	if !ok || err != nil || serr != nil || seq < 0 {
		return time.Time{}, 0, fmt.Errorf("%w: %q", ErrBadCursor, c)
	}
	return day, seq, nil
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
