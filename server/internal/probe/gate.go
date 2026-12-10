package probe

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// DefaultProbeWindow is how long after its issuance a page nonce may add probe evidence: the
// lifetime of the TURN credentials that carry it (stun.Credentials).
const DefaultProbeWindow = 10 * time.Minute

// MaxObservationBytes is the largest observation a Gate passes on: the evidence store's limit for
// the data of one observation (W3's store.MaxObservationBytes). The modules bound their records
// well below it (see CutString), so a larger one is refused here and never reaches the store.
const MaxObservationBytes = 32 << 10

// logEvery is how often a gate logs a repeating condition (a failing store, oversized
// observations); the events in between are counted and reported with the next line.
const logEvery = 10 * time.Second

// ProbeNoncer is what probe modules need from the evidence store besides store.Recorder
// (part of store.Recorder in W3's #41): ProbeNonce resolves a page nonce for probe evidence and
// reports ok only while the nonce may still add some, that is, it was issued less than the probe
// window ago and no payload has consumed it; W3's store also answers ok for a short grace after
// either, for records received before (store.LateObservationGrace). A nonce copied out of a
// bundle, or read from a DNS name, a URL or a TURN username, stops adding evidence once its
// page's payload is in or the window has passed.
type ProbeNoncer interface {
	ProbeNonce(ctx context.Context, nonce string) (sid string, ok bool, err error)
}

// allower is the evidence store's fixed-window counter (W3's Store.Allow); when the Recorder
// offers it, budgets also hold across processes.
type allower interface {
	Allow(ctx context.Context, name, key string, limit int, window time.Duration) (bool, error)
}

// Default sizes of a gate's usage tables (GateConfig.MaxNonces and MaxSessions).
const (
	DefaultMaxNonces   = 1 << 18
	DefaultMaxSessions = 1 << 16
)

// Budget bounds what one page nonce may add through one module.
type Budget struct {
	Records int // observations
	Bytes   int // bytes of observation data
}

// GateConfig configures a Gate.
type GateConfig struct {
	// Module names the budgets, for example "dnsauth".
	Module string
	// Budget per nonce; both limits must be positive.
	Budget Budget
	// Session is what all nonces of one session may add through this module together; both
	// limits must be positive. A session gets a new nonce with every page (and with every call to
	// the session endpoint), so per-nonce budgets alone do not bound what one session holds.
	Session Budget
	// SessionTTL is how long a session's usage counts after the last observation it recorded
	// (default 1 h, the default visitor retention): a session that adds nothing through the module
	// for that long starts a new budget. The store bounds what a session holds overall.
	SessionTTL time.Duration
	// CacheTTL is how long a verdict on a nonce is kept (default 5 s): an admitted nonce may add
	// evidence up to this long after the store stopped admitting it, and a refused one is not
	// asked about again in that time.
	CacheTTL time.Duration
	// Timeout bounds every store call (default 1 s), so a slow store cannot hold a probe.
	Timeout time.Duration
	// MaxNonces bounds the cached verdicts (at most 65536; the oldest make room) and the nonces
	// whose usage is tracked (default 262144). MaxSessions bounds the sessions whose usage is
	// tracked (default 65536). A full usage table makes room for a new key by dropping the least
	// recently used entry with budget left, and a spent entry only when every entry is spent: new
	// nonces and sessions are never refused, and churn cannot give a spent budget back while the
	// table holds unspent entries. The store's Allow counters (when the Recorder has them) keep
	// the record limits across evictions.
	MaxNonces   int
	MaxSessions int
	// Logger receives store errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Gate admits page nonces for one probe module and records the module's observations within a
// per-nonce and a per-session budget, so that neither one nonce nor one session can grow the
// evidence store without bound (a valid nonce is free to get from the collection API). It is
// safe for concurrent use.
type Gate struct {
	cfg     GateConfig
	rec     store.Recorder
	nonces  ProbeNoncer
	allow   allower
	series  SeriesRecorder // nil when the Recorder does not number series
	dropped atomic.Uint64

	mu       sync.Mutex
	verdicts *Bounded[string, struct{}, verdict]
	nonceUse *usageTable
	sessUse  *usageTable
	fullLog  logLimit // evictions from a full usage table
	// Repeating conditions are logged at most every logEvery.
	resolveLog, failLog, bigLog logLimit
}

type verdict struct {
	ok    bool
	sid   string
	until time.Time
	// closedFrom, when set, is the time of the earliest observation the store refused because the
	// nonce had closed. The nonce closed at or before that time, so observations made from then on
	// are refused here; earlier ones still go to the store, which may take observations that were
	// made before the nonce's payload arrived and are written shortly after it.
	closedFrom time.Time
}

// logLimit lets one log line through per interval and counts the events in between, so that a
// failing store or a flood of bad input cannot fill the log.
type logLimit struct {
	last  time.Time
	count int
}

// note counts an event at now and reports whether to log it, with the number of events since the
// last logged one.
func (l *logLimit) note(now time.Time, every time.Duration) (int, bool) {
	l.count++
	if !l.last.IsZero() && now.Sub(l.last) < every {
		return 0, false
	}
	n := l.count
	l.last, l.count = now, 0
	return n, true
}

// usage is what one nonce or session has added within its budget, and when it last added.
type usage struct {
	key            string
	records, bytes int
	last           time.Time
	full           bool       // an observation was refused for lack of budget
	in             *list.List // the list holding the entry
}

// fits reports whether one more observation of size bytes stays within b.
func (u *usage) fits(b Budget, size int) bool {
	return u.records < b.Records && u.bytes+size <= b.Bytes
}

// usageTable tracks usage by key within a budget. An entry counts until ttl after the last
// observation it recorded; after that its key starts from zero. The table holds at most max
// entries. A new key in a full table drops the least recently used entry with budget left, or,
// when every entry is spent, the least recently used spent one. So a flood of new keys never locks
// a visitor out, and it cannot reset a spent budget while unspent entries are left to drop.
type usageTable struct {
	max    int
	ttl    time.Duration
	budget Budget
	keys   map[string]*list.Element // values are *usage
	open   *list.List               // entries with budget left, most recently used first
	spent  *list.List               // spent entries, most recently used first
}

func newUsageTable(max int, ttl time.Duration, budget Budget) *usageTable {
	return &usageTable{max: max, ttl: ttl, budget: budget, keys: map[string]*list.Element{}, open: list.New(), spent: list.New()}
}

// get returns the usage of key, adding an entry when there is none; evicted reports that a full
// table dropped another entry to make room.
func (t *usageTable) get(key string, now time.Time) (u *usage, evicted bool) {
	if el, ok := t.keys[key]; ok {
		u = el.Value.(*usage)
		if now.Sub(u.last) > t.ttl {
			// The budget counts ttl after the last recorded observation: the key starts again.
			*u = usage{key: key, last: now, in: u.in}
		}
		t.touch(u)
		return u, false
	}
	if len(t.keys) >= t.max {
		victim := t.open.Back()
		if victim == nil {
			victim = t.spent.Back()
		}
		if victim != nil {
			v := victim.Value.(*usage)
			v.in.Remove(victim)
			delete(t.keys, v.key)
			evicted = true
		}
	}
	u = &usage{key: key, last: now, in: t.open}
	t.keys[key] = t.open.PushFront(u)
	return u, evicted
}

// touch moves u to the front of the list it belongs in: spent once it refused an observation for
// lack of budget or can take no more, open otherwise.
func (t *usageTable) touch(u *usage) {
	el := t.keys[u.key]
	want := t.open
	if u.full || !u.fits(t.budget, 1) {
		want = t.spent
	}
	if u.in == want {
		want.MoveToFront(el)
		return
	}
	u.in.Remove(el)
	u.in = want
	t.keys[u.key] = want.PushFront(u)
}

// add counts an observation of size bytes for u.
func (t *usageTable) add(u *usage, size int, now time.Time) {
	u.records++
	u.bytes += size
	u.last = now
	t.touch(u)
}

// Len returns the number of entries.
func (t *usageTable) Len() int { return len(t.keys) }

// refuse notes that u had no budget left for an observation.
func (t *usageTable) refuse(u *usage) {
	u.full = true
	t.touch(u)
}

// ErrNoProbeNonce is returned for a Recorder without ProbeNonce: probes refuse to run rather than
// accept nonces they cannot check.
var ErrNoProbeNonce = errors.New("probe: the store.Recorder does not implement ProbeNonce")

// NewGate returns a gate over rec, which must implement ProbeNoncer.
func NewGate(rec store.Recorder, cfg GateConfig) (*Gate, error) {
	pn, ok := rec.(ProbeNoncer)
	if !ok {
		return nil, ErrNoProbeNonce
	}
	if cfg.Budget.Records <= 0 || cfg.Budget.Bytes <= 0 || cfg.Session.Records <= 0 || cfg.Session.Bytes <= 0 {
		return nil, fmt.Errorf("probe: gate %q needs positive nonce and session budgets", cfg.Module)
	}
	if cfg.SessionTTL <= 0 {
		cfg.SessionTTL = time.Hour
	}
	if cfg.CacheTTL <= 0 {
		cfg.CacheTTL = 5 * time.Second
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = time.Second
	}
	if cfg.MaxNonces <= 0 {
		cfg.MaxNonces = DefaultMaxNonces
	}
	if cfg.MaxSessions <= 0 {
		cfg.MaxSessions = DefaultMaxSessions
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	g := &Gate{
		cfg:      cfg,
		rec:      rec,
		nonces:   pn,
		verdicts: NewBounded[string, struct{}, verdict](min(cfg.MaxNonces, 1<<16), 0),
		// A nonce is admitted for DefaultProbeWindow after its issuance, which comes before its
		// first observation, so its usage is not needed after that window and the verdict cache.
		nonceUse: newUsageTable(cfg.MaxNonces, DefaultProbeWindow+cfg.CacheTTL, cfg.Budget),
		sessUse:  newUsageTable(cfg.MaxSessions, cfg.SessionTTL, cfg.Session),
	}
	g.allow, _ = rec.(allower)
	g.series, _ = rec.(SeriesRecorder)
	return g, nil
}

// Admit reports whether nonce may add probe evidence now: it is well formed, the store's
// ProbeNonce admits it and the store has not refused it as closed. Store errors refuse the nonce
// and are not cached.
func (g *Gate) Admit(ctx context.Context, nonce string) bool {
	ok, _ := g.Admitted(ctx, nonce)
	return ok
}

// Admitted is Admit that also reports a failure of the store: the nonce is not admitted then, but
// may be, so a caller should not answer as for a nonce that the store refused.
func (g *Gate) Admitted(ctx context.Context, nonce string) (bool, error) {
	v, ok, err := g.resolve(ctx, nonce)
	return ok && !v.closedAt(g.cfg.Now()), err
}

// closedAt reports whether the store refused an observation made at or before t as closed.
func (v verdict) closedAt(t time.Time) bool {
	return !v.closedFrom.IsZero() && !t.Before(v.closedFrom)
}

// resolve returns the verdict on a nonce, from the cache or the store, whether the store admits
// the nonce, and the store's error when it fails.
func (g *Gate) resolve(ctx context.Context, nonce string) (verdict, bool, error) {
	if !ValidNonce(nonce) {
		return verdict{}, false, nil
	}
	now := g.cfg.Now()
	g.mu.Lock()
	v, ok := g.verdicts.Get(nonce)
	g.mu.Unlock()
	if ok && now.Before(v.until) {
		return v, v.ok, nil
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), g.cfg.Timeout)
	defer cancel()
	sid, admitted, err := g.nonces.ProbeNonce(ctx, nonce)
	if err != nil {
		g.mu.Lock()
		n, log := g.resolveLog.note(now, logEvery)
		g.mu.Unlock()
		if log {
			g.cfg.Logger.Error("probe: resolve nonce", "module", g.cfg.Module, "err", err, "count", n)
		}
		return verdict{}, false, err
	}
	fresh := verdict{ok: admitted, sid: sid, until: now.Add(g.cfg.CacheTTL)}
	g.mu.Lock()
	if old, ok := g.verdicts.Delete(nonce); ok { // re-added as the newest entry
		fresh.closedFrom = old.closedFrom // a nonce never reopens
	}
	g.verdicts.Add(nonce, struct{}{}, fresh)
	g.mu.Unlock()
	return fresh, admitted, nil
}

// Outcome says what RecordOutcome did with an observation.
type Outcome int

// Outcomes of RecordOutcome.
const (
	Recorded Outcome = iota // stored
	Refused                 // over a budget or the size limit, a usage table is full, or the series is full
	Closed                  // the nonce may not add evidence: not admitted, or closed before the write
	Failed                  // the store failed
)

// Record stores obs for nonce unless the nonce's or its session's budget is spent, and reports
// whether it did. Callers check Admit first.
func (g *Gate) Record(ctx context.Context, nonce string, obs store.Observation) bool {
	return g.RecordOutcome(ctx, nonce, obs) == Recorded
}

// RecordOutcome is Record that says why an observation was not stored. obs.At is when the
// observation was made (the packet or request arrived): the store judges by it whether a nonce
// that has closed since still takes the observation.
func (g *Gate) RecordOutcome(ctx context.Context, nonce string, obs store.Observation) Outcome {
	return g.record(ctx, nonce, obs, Series{})
}

// RecordInSeries is RecordOutcome for an observation of a store series (see SeriesRecorder): the
// store numbers it and counts s.Distinct against s.MaxDistinct. Only observations the gate
// admits, within the budgets, reach the store, so nothing else takes a place in the series.
// Without a SeriesRecorder the observation fails (ErrNoSeries).
func (g *Gate) RecordInSeries(ctx context.Context, nonce string, obs store.Observation, s Series) Outcome {
	return g.record(ctx, nonce, obs, s)
}

func (g *Gate) record(ctx context.Context, nonce string, obs store.Observation, series Series) Outcome {
	size := len(obs.Data)
	now := g.cfg.Now()
	if size > MaxObservationBytes {
		g.dropped.Add(1)
		g.mu.Lock()
		n, log := g.bigLog.note(now, logEvery)
		g.mu.Unlock()
		if log {
			g.cfg.Logger.Warn("probe: observation over the store's size limit dropped",
				"module", g.cfg.Module, "kind", obs.Kind, "bytes", size, "count", n)
		}
		return Refused
	}
	v, ok, err := g.resolve(ctx, nonce)
	at := obs.At
	if at.IsZero() {
		at = now
	}
	if err != nil {
		return Failed // the store failed, which resolve logged
	}
	if !ok || v.closedAt(at) {
		g.dropped.Add(1)
		return Closed
	}
	sid := v.sid
	g.mu.Lock()
	nu, nonceEvicted := g.nonceUse.get(nonce, now)
	su, sessionEvicted := g.sessUse.get(sid, now)
	nonceFits, sessionFits := nu.fits(g.cfg.Budget, size), su.fits(g.cfg.Session, size)
	fits := nonceFits && sessionFits
	if fits {
		g.nonceUse.add(nu, size, now)
		g.sessUse.add(su, size, now)
	}
	if !nonceFits {
		g.nonceUse.refuse(nu)
	}
	if !sessionFits {
		g.sessUse.refuse(su)
	}
	evictions, logFull := 0, false
	if nonceEvicted || sessionEvicted {
		evictions, logFull = g.fullLog.note(now, time.Minute)
	}
	g.mu.Unlock()
	if logFull {
		g.cfg.Logger.Warn("probe: usage table full; dropping the least recently used entries",
			"module", g.cfg.Module, "count", evictions)
	}
	if !fits {
		g.dropped.Add(1)
		return Refused
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), g.cfg.Timeout)
	defer cancel()
	if g.allow != nil {
		ok, err := g.allow.Allow(ctx, "probe:"+g.cfg.Module, nonce, g.cfg.Budget.Records, DefaultProbeWindow)
		if err == nil && ok {
			ok, err = g.allow.Allow(ctx, "probe-session:"+g.cfg.Module, sid, g.cfg.Session.Records, g.cfg.SessionTTL)
		}
		if err == nil && !ok {
			g.dropped.Add(1)
			return Refused
		}
	}
	if err := g.store(ctx, nonce, obs, series); err != nil {
		if errors.Is(err, ErrSeriesFull) { // W3's error once #41 is on main
			// The series has taken as many distinct values as it may: a refusal, not a failure.
			g.dropped.Add(1)
			return Refused
		}
		// The store refuses a nonce that closed after the verdict: its payload arrived or it
		// expired (W3's store.ErrNonceClosed). That is a refusal, not a failure. The store's
		// NonceSession tells the two apart: it resolves open nonces only.
		if _, open, perr := g.rec.NonceSession(ctx, nonce); perr == nil && !open {
			g.closeFrom(nonce, v, at)
			g.dropped.Add(1)
			g.cfg.Logger.Debug("probe: nonce closed before the observation was stored", "module", g.cfg.Module, "err", err)
			return Closed
		}
		g.mu.Lock()
		n, log := g.failLog.note(now, logEvery)
		g.mu.Unlock()
		if log {
			g.cfg.Logger.Error("probe: record observation", "module", g.cfg.Module, "err", err, "count", n)
		}
		return Failed
	}
	return Recorded
}

// store hands obs to the store: to ObserveNonceSeries for an observation of a series, else to
// ObserveNonce.
func (g *Gate) store(ctx context.Context, nonce string, obs store.Observation, s Series) error {
	if s.Name == "" {
		return g.rec.ObserveNonce(ctx, nonce, obs)
	}
	if g.series == nil {
		return ErrNoSeries
	}
	return g.series.ObserveNonceSeries(ctx, nonce, obs, s.Name, s.Distinct, s.MaxDistinct)
}

// closeFrom notes that the store refused an observation made at at because the nonce had closed:
// observations made from then on skip the store. v is the verdict the observation was judged by,
// in case the cache has dropped it since.
func (g *Gate) closeFrom(nonce string, v verdict, at time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if cur, ok := g.verdicts.Get(nonce); ok {
		v = cur
	}
	if v.closedFrom.IsZero() || at.Before(v.closedFrom) {
		v.closedFrom = at
	}
	if !g.verdicts.Set(nonce, v) {
		g.verdicts.Add(nonce, struct{}{}, v)
	}
}

// Dropped returns how many observations were not recorded: over a budget or the size limit, for a
// closed nonce, or because a usage table was full.
func (g *Gate) Dropped() uint64 { return g.dropped.Load() }
