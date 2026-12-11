package probe

import (
	"container/list"
	"net"
	"net/netip"
)

// Bounded is an insertion-ordered map that never grows past its capacity. Adding a key to a full
// map evicts the oldest entry, and one group (for example a client IP) holds at most perGroup
// entries, its own oldest giving way. New keys are never refused, so a flood of junk keys cannot
// lock legitimate ones out of the table; it can only age them out, which takes a flood of
// capacity entries within a legitimate entry's lifetime. It is not safe for concurrent use.
type Bounded[K, G comparable, V any] struct {
	capacity int
	perGroup int
	items    map[K]*boundedEntry[K, G, V]
	order    list.List // *boundedEntry, oldest first
	groups   map[G]*list.List
}

type boundedEntry[K, G comparable, V any] struct {
	key     K
	group   G
	value   V
	inOrder *list.Element
	inGroup *list.Element
}

// NewBounded returns an empty map. A capacity or perGroup of zero or less means no limit.
func NewBounded[K, G comparable, V any](capacity, perGroup int) *Bounded[K, G, V] {
	return &Bounded[K, G, V]{
		capacity: capacity,
		perGroup: perGroup,
		items:    make(map[K]*boundedEntry[K, G, V]),
		groups:   make(map[G]*list.List),
	}
}

// Len returns the number of entries.
func (b *Bounded[K, G, V]) Len() int { return len(b.items) }

// Get returns the value of k.
func (b *Bounded[K, G, V]) Get(k K) (V, bool) {
	if e, ok := b.items[k]; ok {
		return e.value, true
	}
	var zero V
	return zero, false
}

// Set replaces the value of an existing key without changing its age or group. It reports whether
// k exists.
func (b *Bounded[K, G, V]) Set(k K, v V) bool {
	if e, ok := b.items[k]; ok {
		e.value = v
		return true
	}
	return false
}

// Add stores v under k in group g and returns the values it evicted to make room. An existing k
// keeps its age and group and only gets the new value.
func (b *Bounded[K, G, V]) Add(k K, g G, v V) []V {
	if e, ok := b.items[k]; ok {
		e.value = v
		return nil
	}
	var evicted []V
	if gl := b.groups[g]; b.perGroup > 0 && gl != nil && gl.Len() >= b.perGroup {
		evicted = append(evicted, b.remove(gl.Front().Value.(*boundedEntry[K, G, V])))
	}
	if b.capacity > 0 && len(b.items) >= b.capacity {
		evicted = append(evicted, b.remove(b.order.Front().Value.(*boundedEntry[K, G, V])))
	}
	e := &boundedEntry[K, G, V]{key: k, group: g, value: v}
	e.inOrder = b.order.PushBack(e)
	gl := b.groups[g]
	if gl == nil {
		gl = list.New()
		b.groups[g] = gl
	}
	e.inGroup = gl.PushBack(e)
	b.items[k] = e
	return evicted
}

// Delete removes k and returns its value.
func (b *Bounded[K, G, V]) Delete(k K) (V, bool) {
	e, ok := b.items[k]
	if !ok {
		var zero V
		return zero, false
	}
	return b.remove(e), true
}

// Range calls f for every entry, oldest first, until f returns false. f may delete the entry it
// is called with, but no other.
func (b *Bounded[K, G, V]) Range(f func(k K, v V) bool) {
	for el := b.order.Front(); el != nil; {
		next := el.Next()
		e := el.Value.(*boundedEntry[K, G, V])
		if !f(e.key, e.value) {
			return
		}
		el = next
	}
}

func (b *Bounded[K, G, V]) remove(e *boundedEntry[K, G, V]) V {
	b.order.Remove(e.inOrder)
	gl := b.groups[e.group]
	gl.Remove(e.inGroup)
	if gl.Len() == 0 {
		delete(b.groups, e.group)
	}
	delete(b.items, e.key)
	return e.value
}

// SourcePrefix returns the network that per-client limits count a peer address against: the /24
// of an IPv4 address and the /48 of an IPv6 one, the smallest blocks that are routed on their own
// and the networks that the capture server's other limits count (internal/ingest). It is the zero
// Prefix when addr carries no IP.
func SourcePrefix(addr net.Addr) netip.Prefix {
	ip := SourceIP(addr).WithZone("")
	if !ip.IsValid() {
		return netip.Prefix{}
	}
	bits := 48
	if ip.Is4() {
		bits = 24
	}
	p, _ := ip.Prefix(bits)
	return p
}

// SourceIP returns the IP of a UDP or TCP peer address (IPv4-mapped IPv6 unmapped), the group
// that per-client limits count against, or the zero Addr when addr carries none.
func SourceIP(addr net.Addr) netip.Addr {
	switch a := addr.(type) {
	case *net.UDPAddr:
		return a.AddrPort().Addr().Unmap()
	case *net.TCPAddr:
		return a.AddrPort().Addr().Unmap()
	}
	if addr == nil {
		return netip.Addr{}
	}
	if ap, err := netip.ParseAddrPort(addr.String()); err == nil {
		return ap.Addr().Unmap()
	}
	return netip.Addr{}
}
