package probe

import (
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

// ProbeNoncer is what probe modules need from the evidence store besides store.Recorder
// (proposed to W3 for store.Recorder): ProbeNonce resolves a page nonce for probe evidence and
// reports ok only while the nonce may still add some, that is, it was issued less than the probe
// window ago and no payload has consumed it. A nonce copied out of a bundle, or read from a DNS
// name, a URL or a TURN username, stops adding evidence once its page's payload is in or the
// window has passed.
type ProbeNoncer interface {
	ProbeNonce(ctx context.Context, nonce string) (sid string, ok bool, err error)
}

// allower is the evidence store's fixed-window counter (W3's Store.Allow); when the Recorder
// offers it, budgets also hold across processes.
type allower interface {
	Allow(ctx context.Context, name, key string, limit int, window time.Duration) (bool, error)
}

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
	// SessionTTL is how long a session's usage is kept after its last observation (default 1 h,
	// the default visitor retention).
	SessionTTL time.Duration
	// CacheTTL is how long a verdict on a nonce is kept (default 5 s): an admitted nonce may add
	// evidence up to this long after the store stopped admitting it, and a refused one is not
	// asked about again in that time.
	CacheTTL time.Duration
	// Timeout bounds every store call (default 1 s), so a slow store cannot hold a probe.
	Timeout time.Duration
	// MaxNonces bounds the cached verdicts (at most 65536; the oldest make room) and the nonces
	// whose usage is tracked (default 262144). MaxSessions bounds the sessions whose usage is
	// tracked (default 65536). Usage is never evicted: a full table refuses new nonces or sessions
	// until entries expire, so a flood of new keys cannot reset anyone's budget.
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
	dropped atomic.Uint64

	mu       sync.Mutex
	verdicts *Bounded[string, struct{}, verdict]
	nonceUse *usageTable
	sessUse  *usageTable
	fullLog  time.Time // when a full usage table was last logged
}

type verdict struct {
	ok    bool
	sid   string
	until time.Time
}

// usage is what one nonce or session has added, and when it last did.
type usage struct {
	records, bytes int
	last           time.Time
}

// usageTable tracks usage by key. Entries expire ttl after their last use. A full table refuses
// new keys rather than evicting, and sweeps for expired entries at most once a second.
type usageTable struct {
	max       int
	ttl       time.Duration
	entries   map[string]*usage
	lastSweep time.Time
}

func newUsageTable(max int, ttl time.Duration) *usageTable {
	return &usageTable{max: max, ttl: ttl, entries: make(map[string]*usage)}
}

// get returns the usage of key, adding it when there is room; ok is false when the table is full.
func (t *usageTable) get(key string, now time.Time) (*usage, bool) {
	if u, ok := t.entries[key]; ok {
		return u, true
	}
	if len(t.entries) >= t.max && now.Sub(t.lastSweep) >= time.Second {
		t.lastSweep = now
		for k, u := range t.entries {
			if now.Sub(u.last) > t.ttl {
				delete(t.entries, k)
			}
		}
	}
	if len(t.entries) >= t.max {
		return nil, false
	}
	u := &usage{last: now}
	t.entries[key] = u
	return u, true
}

// fits reports whether one more observation of size bytes stays within b.
func (u *usage) fits(b Budget, size int) bool {
	return u.records < b.Records && u.bytes+size <= b.Bytes
}

func (u *usage) add(size int, now time.Time) {
	u.records++
	u.bytes += size
	u.last = now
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
		cfg.MaxNonces = 1 << 18
	}
	if cfg.MaxSessions <= 0 {
		cfg.MaxSessions = 1 << 16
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
		nonceUse: newUsageTable(cfg.MaxNonces, DefaultProbeWindow+cfg.CacheTTL),
		sessUse:  newUsageTable(cfg.MaxSessions, cfg.SessionTTL),
	}
	g.allow, _ = rec.(allower)
	return g, nil
}

// Admit reports whether nonce may add probe evidence now: it is well formed and the store's
// ProbeNonce admits it. Store errors refuse the nonce and are not cached.
func (g *Gate) Admit(ctx context.Context, nonce string) bool {
	_, ok := g.resolve(ctx, nonce)
	return ok
}

// resolve returns the session of an admitted nonce, from the verdict cache or the store.
func (g *Gate) resolve(ctx context.Context, nonce string) (string, bool) {
	if !ValidNonce(nonce) {
		return "", false
	}
	now := g.cfg.Now()
	g.mu.Lock()
	v, ok := g.verdicts.Get(nonce)
	g.mu.Unlock()
	if ok && now.Before(v.until) {
		return v.sid, v.ok
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), g.cfg.Timeout)
	defer cancel()
	sid, admitted, err := g.nonces.ProbeNonce(ctx, nonce)
	if err != nil {
		g.cfg.Logger.Error("probe: resolve nonce", "module", g.cfg.Module, "err", err)
		return "", false
	}
	g.mu.Lock()
	g.verdicts.Delete(nonce) // re-added as the newest entry
	g.verdicts.Add(nonce, struct{}{}, verdict{ok: admitted, sid: sid, until: now.Add(g.cfg.CacheTTL)})
	g.mu.Unlock()
	return sid, admitted
}

// Outcome says what RecordOutcome did with an observation.
type Outcome int

// Outcomes of RecordOutcome.
const (
	Recorded Outcome = iota // stored
	Refused                 // over the nonce's or session's budget, or a usage table is full
	Closed                  // the nonce may not add evidence: not admitted, or closed before the write
	Failed                  // the store failed
)

// Record stores obs for nonce unless the nonce's or its session's budget is spent, and reports
// whether it did. Callers check Admit first.
func (g *Gate) Record(ctx context.Context, nonce string, obs store.Observation) bool {
	return g.RecordOutcome(ctx, nonce, obs) == Recorded
}

// RecordOutcome is Record that says why an observation was not stored.
func (g *Gate) RecordOutcome(ctx context.Context, nonce string, obs store.Observation) Outcome {
	sid, ok := g.resolve(ctx, nonce)
	if !ok {
		g.dropped.Add(1)
		return Closed
	}
	size := len(obs.Data)
	now := g.cfg.Now()
	g.mu.Lock()
	nu, okNonce := g.nonceUse.get(nonce, now)
	su, okSession := g.sessUse.get(sid, now)
	full := !okNonce || !okSession
	fits := !full && nu.fits(g.cfg.Budget, size) && su.fits(g.cfg.Session, size)
	if fits {
		nu.add(size, now)
		su.add(size, now)
	}
	logFull := full && now.Sub(g.fullLog) >= time.Minute
	if logFull {
		g.fullLog = now
	}
	g.mu.Unlock()
	if logFull {
		g.cfg.Logger.Warn("probe: usage table full; refusing observations of new nonces and sessions", "module", g.cfg.Module)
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
	if err := g.rec.ObserveNonce(ctx, nonce, obs); err != nil {
		// The store refuses a nonce that closed after Admit: its payload arrived or the window
		// ended (W3's store.ErrNonceClosed). That is a refusal, not a failure.
		if _, open, perr := g.nonces.ProbeNonce(ctx, nonce); perr == nil && !open {
			g.close(nonce)
			g.dropped.Add(1)
			g.cfg.Logger.Debug("probe: nonce closed before the observation was stored", "module", g.cfg.Module, "err", err)
			return Closed
		}
		g.cfg.Logger.Error("probe: record observation", "module", g.cfg.Module, "err", err)
		return Failed
	}
	return Recorded
}

// close caches a refusal for nonce, so later observations skip the store until CacheTTL ends.
func (g *Gate) close(nonce string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.verdicts.Delete(nonce)
	g.verdicts.Add(nonce, struct{}{}, verdict{ok: false, until: g.cfg.Now().Add(g.cfg.CacheTTL)})
}

// Dropped returns how many observations were not recorded: over a budget, for a closed nonce, or
// because a usage table was full.
func (g *Gate) Dropped() uint64 { return g.dropped.Load() }
