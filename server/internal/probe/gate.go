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
	// Module names the budget, for example "dnsauth".
	Module string
	// Budget per nonce; both limits must be positive.
	Budget Budget
	// CacheTTL is how long a verdict on a nonce is kept (default 5 s): an admitted nonce may add
	// evidence up to this long after the store stopped admitting it, and a refused one is not
	// asked about again in that time.
	CacheTTL time.Duration
	// Timeout bounds every store call (default 1 s), so a slow store cannot hold a probe.
	Timeout time.Duration
	// MaxNonces bounds the nonces with a cached verdict and the nonces with a budget in use
	// (default 65536 each); the oldest make room.
	MaxNonces int
	// Logger receives store errors; slog.Default() when nil.
	Logger *slog.Logger
	// Now returns the current time; time.Now when nil. For tests.
	Now func() time.Time
}

// Gate admits page nonces for one probe module and records the module's observations within a
// per-nonce budget, so that no nonce can grow the evidence store without bound (a valid nonce is
// free to get from the collection API). It is safe for concurrent use.
type Gate struct {
	cfg     GateConfig
	rec     store.Recorder
	nonces  ProbeNoncer
	allow   allower
	dropped atomic.Uint64

	mu       sync.Mutex
	verdicts *Bounded[string, struct{}, verdict]
	usage    *Bounded[string, struct{}, *usage]
}

type verdict struct {
	ok    bool
	until time.Time
}

type usage struct{ records, bytes int }

// ErrNoProbeNonce is returned for a Recorder without ProbeNonce: probes refuse to run rather than
// accept nonces they cannot check.
var ErrNoProbeNonce = errors.New("probe: the store.Recorder does not implement ProbeNonce")

// NewGate returns a gate over rec, which must implement ProbeNoncer.
func NewGate(rec store.Recorder, cfg GateConfig) (*Gate, error) {
	pn, ok := rec.(ProbeNoncer)
	if !ok {
		return nil, ErrNoProbeNonce
	}
	if cfg.Budget.Records <= 0 || cfg.Budget.Bytes <= 0 {
		return nil, fmt.Errorf("probe: gate %q needs a positive budget", cfg.Module)
	}
	if cfg.CacheTTL <= 0 {
		cfg.CacheTTL = 5 * time.Second
	}
	if cfg.Timeout <= 0 {
		cfg.Timeout = time.Second
	}
	if cfg.MaxNonces <= 0 {
		cfg.MaxNonces = 1 << 16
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
		verdicts: NewBounded[string, struct{}, verdict](cfg.MaxNonces, 0),
		usage:    NewBounded[string, struct{}, *usage](cfg.MaxNonces, 0),
	}
	g.allow, _ = rec.(allower)
	return g, nil
}

// Admit reports whether nonce may add probe evidence now: it is well formed and the store's
// ProbeNonce admits it. Store errors refuse the nonce and are not cached.
func (g *Gate) Admit(ctx context.Context, nonce string) bool {
	if !ValidNonce(nonce) {
		return false
	}
	now := g.cfg.Now()
	g.mu.Lock()
	v, ok := g.verdicts.Get(nonce)
	g.mu.Unlock()
	if ok && now.Before(v.until) {
		return v.ok
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), g.cfg.Timeout)
	defer cancel()
	_, admitted, err := g.nonces.ProbeNonce(ctx, nonce)
	if err != nil {
		g.cfg.Logger.Error("probe: resolve nonce", "module", g.cfg.Module, "err", err)
		return false
	}
	g.mu.Lock()
	g.verdicts.Delete(nonce) // re-added as the newest entry
	g.verdicts.Add(nonce, struct{}{}, verdict{ok: admitted, until: now.Add(g.cfg.CacheTTL)})
	g.mu.Unlock()
	return admitted
}

// Record stores obs for nonce unless the nonce's budget is spent, and reports whether it did.
// Callers check Admit first.
func (g *Gate) Record(ctx context.Context, nonce string, obs store.Observation) bool {
	size := len(obs.Data)
	g.mu.Lock()
	u, ok := g.usage.Get(nonce)
	if !ok {
		u = &usage{}
		g.usage.Add(nonce, struct{}{}, u)
	}
	over := u.records >= g.cfg.Budget.Records || u.bytes+size > g.cfg.Budget.Bytes
	if !over {
		u.records++
		u.bytes += size
	}
	g.mu.Unlock()
	if over {
		g.dropped.Add(1)
		return false
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), g.cfg.Timeout)
	defer cancel()
	if g.allow != nil {
		ok, err := g.allow.Allow(ctx, "probe:"+g.cfg.Module, nonce, g.cfg.Budget.Records, DefaultProbeWindow)
		if err == nil && !ok {
			g.dropped.Add(1)
			return false
		}
	}
	if err := g.rec.ObserveNonce(ctx, nonce, obs); err != nil {
		// The store refuses a nonce that closed after Admit: its payload arrived or the window
		// ended (W3's store.ErrNonceClosed). That is a refusal, not a failure.
		if _, open, perr := g.nonces.ProbeNonce(ctx, nonce); perr == nil && !open {
			g.close(nonce)
			g.dropped.Add(1)
			g.cfg.Logger.Debug("probe: nonce closed before the observation was stored", "module", g.cfg.Module, "err", err)
			return false
		}
		g.cfg.Logger.Error("probe: record observation", "module", g.cfg.Module, "err", err)
		return false
	}
	return true
}

// close caches a refusal for nonce, so later observations skip the store until CacheTTL ends.
func (g *Gate) close(nonce string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.verdicts.Delete(nonce)
	g.verdicts.Add(nonce, struct{}{}, verdict{ok: false, until: g.cfg.Now().Add(g.cfg.CacheTTL)})
}

// Dropped returns how many observations were not recorded because their nonce's budget was
// spent.
func (g *Gate) Dropped() uint64 { return g.dropped.Load() }
