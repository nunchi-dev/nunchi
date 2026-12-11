package probe

import (
	"net/netip"
	"sync"
	"time"
)

// Rate counts what each client network (SourcePrefix) sends a service in the current minute. The
// UDP probes drop or shorten what a network sends past its share, before anything costly is done
// with it. A UDP source is not proven, so the count bounds both what one network can make the
// server do and what a flood with that network's forged addresses can make the server send to it.
//
// It remembers at most maxRateNetworks networks. A flood from more than that makes it forget some,
// at random, whose count then starts again. It is safe for concurrent use.
type Rate struct {
	now    func() time.Time
	mu     sync.Mutex
	minute int64
	counts map[netip.Prefix]int
}

const maxRateNetworks = 1 << 16

// NewRate returns an empty Rate; now is time.Now when nil.
func NewRate(now func() time.Time) *Rate {
	if now == nil {
		now = time.Now
	}
	return &Rate{now: now, counts: map[netip.Prefix]int{}}
}

// Count counts one more event of network and returns how many it had in this minute. All sources
// without an IP address are one network.
func (r *Rate) Count(network netip.Prefix) int {
	minute := r.now().Unix() / 60
	r.mu.Lock()
	defer r.mu.Unlock()
	if minute != r.minute {
		r.minute = minute
		clear(r.counts)
	}
	n, known := r.counts[network]
	if !known && len(r.counts) >= maxRateNetworks {
		for other := range r.counts { // in no order
			delete(r.counts, other)
			break
		}
	}
	r.counts[network] = n + 1
	return n + 1
}

// Share bounds how much each client network holds of something that all networks share, such as
// the places of a queue. It is safe for concurrent use.
type Share struct {
	max  int
	mu   sync.Mutex
	held map[netip.Prefix]int
}

// NewShare returns a Share of max places a network.
func NewShare(max int) *Share { return &Share{max: max, held: map[netip.Prefix]int{}} }

// Take reports whether network may hold one more place, which it then does until Release.
func (s *Share) Take(network netip.Prefix) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.held[network] >= s.max {
		return false
	}
	s.held[network]++
	return true
}

// Release ends what one Take allowed.
func (s *Share) Release(network netip.Prefix) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.held[network]--; s.held[network] <= 0 {
		delete(s.held, network)
	}
}
