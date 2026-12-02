package stun

import (
	"net/netip"
	"slices"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// attributor ties unauthenticated STUN requests to sessions by source address.
//
// A browser gathers the server-reflexive and relay candidates of one interface from a single
// socket, so its plain Binding request and its authenticated TURN Allocate reach a probe address
// from the same mapped address. Requests from a source wait up to hold for an authentication from
// that source; once it arrives, they and every request from the source in the following window
// are attributed to the authenticated session. Requests that nobody claims are released
// unattributed.
type attributor struct {
	hold      time.Duration
	window    time.Duration
	maxPerKey int

	mu sync.Mutex
	// pending holds requests per source key until an authentication from that source claims them.
	// recent holds the sources that authenticated, until their window ends. Both are bounded and
	// evict their oldest entries instead of refusing new ones, so a flood of junk sources can age
	// a visitor's entries out (it needs maxPendingSources sources within one round trip) but can
	// never lock visitors out; one client IP holds at most maxSourcesPerIP keys in each.
	pending *probe.Bounded[string, netip.Addr, []pendingTx]
	recent  *probe.Bounded[string, netip.Addr, recentAuth]
}

// Bounds of the attribution tables.
const (
	maxPendingSources = 8192
	maxRecentSources  = 16384
	maxSourcesPerIP   = 64
	maxPendingPerKey  = 32
)

type pendingTx struct {
	tx       Transaction
	at       time.Time
	deadline time.Time
}

type recentAuth struct {
	nonce    string
	username string
	until    time.Time
}

// emission is a record ready to be recorded; nonce is empty for unattributed records.
type emission struct {
	nonce string
	tx    Transaction
	at    time.Time // when the request arrived
}

func newAttributor(hold, window time.Duration) *attributor {
	return newAttributorLimits(hold, window, maxPendingSources, maxRecentSources, maxSourcesPerIP, maxPendingPerKey)
}

func newAttributorLimits(hold, window time.Duration, pending, recent, perIP, perKey int) *attributor {
	return &attributor{
		hold:      hold,
		window:    window,
		maxPerKey: perKey,
		pending:   probe.NewBounded[string, netip.Addr, []pendingTx](pending, perIP),
		recent:    probe.NewBounded[string, netip.Addr, recentAuth](recent, perIP),
	}
}

func attributeTo(tx Transaction, username string) Transaction {
	if tx.Username != "" && tx.Username == username {
		tx.Attribution = AttributedByCredential
	} else {
		tx.Attribution = AttributedBySource
	}
	return tx
}

func unattributed(list []pendingTx) []emission {
	out := make([]emission, 0, len(list))
	for _, p := range list {
		out = append(out, emission{tx: p.tx, at: p.at})
	}
	return out
}

// packet registers a request received from key (probe address and source address; ip is the
// source IP) and returns the records that can be emitted now.
func (a *attributor) packet(key string, ip netip.Addr, tx Transaction, now time.Time) []emission {
	a.mu.Lock()
	defer a.mu.Unlock()
	if r, ok := a.recent.Get(key); ok && now.Before(r.until) {
		return []emission{{nonce: r.nonce, tx: attributeTo(tx, r.username), at: now}}
	}
	list, _ := a.pending.Get(key)
	list = append(list, pendingTx{tx: tx, at: now, deadline: now.Add(a.hold)})
	var out []emission
	if len(list) > a.maxPerKey {
		out = append(out, emission{tx: list[0].tx, at: list[0].at})
		list = slices.Clone(list[1:])
	}
	for _, evicted := range a.pending.Add(key, ip, list) {
		out = append(out, unattributed(evicted)...)
	}
	return out
}

// verified records a successful TURN authentication from key and returns the pending requests
// from that source, now attributed to nonce.
func (a *attributor) verified(key string, ip netip.Addr, nonce, username string, now time.Time) []emission {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.recent.Delete(key) // re-added as the newest entry
	a.recent.Add(key, ip, recentAuth{nonce: nonce, username: username, until: now.Add(a.window)})
	list, _ := a.pending.Delete(key)
	out := make([]emission, 0, len(list))
	for _, p := range list {
		out = append(out, emission{nonce: nonce, tx: attributeTo(p.tx, username), at: p.at})
	}
	return out
}

// expire releases the requests whose hold time has passed, unattributed, and forgets expired
// authentications.
func (a *attributor) expire(now time.Time) []emission {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []emission
	a.pending.Range(func(key string, list []pendingTx) bool {
		i := 0
		for ; i < len(list) && !now.Before(list[i].deadline); i++ {
			out = append(out, emission{tx: list[i].tx, at: list[i].at})
		}
		if i == len(list) {
			a.pending.Delete(key)
		} else if i > 0 {
			a.pending.Set(key, list[i:])
		}
		return true
	})
	a.recent.Range(func(key string, r recentAuth) bool {
		if !now.Before(r.until) {
			a.recent.Delete(key)
		}
		return true
	})
	return out
}

// drain releases every pending request, unattributed.
func (a *attributor) drain() []emission {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []emission
	a.pending.Range(func(key string, list []pendingTx) bool {
		out = append(out, unattributed(list)...)
		a.pending.Delete(key)
		return true
	})
	return out
}
