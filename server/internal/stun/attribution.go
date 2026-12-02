package stun

import (
	"sync"
	"time"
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
	maxKeys   int
	maxPerKey int

	mu      sync.Mutex
	pending map[string][]pendingTx
	recent  map[string]recentAuth
}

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
	return &attributor{
		hold:      hold,
		window:    window,
		maxKeys:   8192,
		maxPerKey: 32,
		pending:   make(map[string][]pendingTx),
		recent:    make(map[string]recentAuth),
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

// packet registers a received request from key (probe address and source address) and returns
// the records that can be emitted now.
func (a *attributor) packet(key string, tx Transaction, now time.Time) []emission {
	a.mu.Lock()
	defer a.mu.Unlock()
	if r, ok := a.recent[key]; ok && now.Before(r.until) {
		return []emission{{nonce: r.nonce, tx: attributeTo(tx, r.username), at: now}}
	}
	list, known := a.pending[key]
	if !known && len(a.pending) >= a.maxKeys {
		return []emission{{tx: tx, at: now}}
	}
	list = append(list, pendingTx{tx: tx, at: now, deadline: now.Add(a.hold)})
	var out []emission
	if len(list) > a.maxPerKey {
		out = append(out, emission{tx: list[0].tx, at: list[0].at})
		list = list[1:]
	}
	a.pending[key] = list
	return out
}

// verified records a successful TURN authentication from key and returns the pending requests
// from that source, now attributed to nonce.
func (a *attributor) verified(key, nonce, username string, now time.Time) []emission {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.recent[key] = recentAuth{nonce: nonce, username: username, until: now.Add(a.window)}
	list := a.pending[key]
	delete(a.pending, key)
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
	for key, list := range a.pending {
		i := 0
		for ; i < len(list) && !now.Before(list[i].deadline); i++ {
			out = append(out, emission{tx: list[i].tx, at: list[i].at})
		}
		if i == len(list) {
			delete(a.pending, key)
		} else if i > 0 {
			a.pending[key] = list[i:]
		}
	}
	for key, r := range a.recent {
		if !now.Before(r.until) {
			delete(a.recent, key)
		}
	}
	return out
}

// drain releases every pending request, unattributed.
func (a *attributor) drain() []emission {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []emission
	for key, list := range a.pending {
		for _, p := range list {
			out = append(out, emission{tx: p.tx, at: p.at})
		}
		delete(a.pending, key)
	}
	return out
}
