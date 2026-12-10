package syncap

import (
	"bytes"
	"context"
	"net/netip"
	"slices"
	"sync"
	"time"
)

const (
	defaultTTL      = 30 * time.Second
	defaultMaxKeys  = 65536
	defaultMaxBytes = 16 << 20

	// maxPacketsPerKey bounds the SYNs kept for one connection, its retransmissions included.
	maxPacketsPerKey = 16

	// dupWindow is how close in time a packet must arrive to a stored one with the same bytes to
	// count as a copy of it. A packet socket bound to no interface sees a frame once for each device
	// it passes (a bond's slave and the bond, a VLAN's parent and the VLAN, a bridge port and the
	// bridge), with the same bytes and the same kernel receive time. A retransmitted SYN comes one
	// retransmission timeout later, normally a second, and also differs in its IP ID or TCP
	// timestamp when the client sends them.
	dupWindow = 5 * time.Millisecond
)

type tableKey struct {
	addr  netip.Addr
	port  uint16
	local uint16
	other bool // SYNs that may have been for another host (addOther)
}

// keyOf normalises the client address: an IPv4-mapped IPv6 address is unmapped and an IPv6 zone is
// dropped. The address of an accepted connection from a link-local peer carries a zone
// (fe80::1%eth0) that the source address of a packet never does.
func keyOf(remote netip.AddrPort, local uint16) tableKey {
	return tableKey{addr: remote.Addr().Unmap().WithZone(""), port: remote.Port(), local: local}
}

// tableEntry holds the SYNs of one connection, or is a placeholder that a Take waits on.
type tableEntry struct {
	key        tableKey
	pkts       []Packet
	dsts       []netip.Addr // where each of pkts was sent
	bytes      int          // packet bytes in pkts
	created    time.Time
	ready      chan struct{} // closed when the first packet arrives
	waiters    int           // Takes waiting for the first packet; the entry is kept meanwhile
	prev, next *tableEntry   // creation order
}

// Table holds SYNs keyed by (client address, client port, local port) until the connection is
// accepted (plan §6.2). It keeps the first SYN of a connection whole, its retransmissions as their
// IP and TCP headers, and one copy of a packet seen twice. It is bounded by its number of entries
// and by the packet bytes they hold: to stay within both it evicts its oldest entries first, but
// never an entry that a Take is waiting on.
type Table struct {
	mu       sync.Mutex
	m        map[tableKey]*tableEntry
	order    tableEntry // sentinel of the entries in creation order; order.next is the oldest
	bytes    int
	ttl      time.Duration
	maxKeys  int
	maxBytes int
	now      func() time.Time
}

// NewTable returns a table; zero values select a 30 s TTL and 65536 entries. The table holds at
// most 16 MiB of packets.
func NewTable(ttl time.Duration, max int, now func() time.Time) *Table {
	return newTable(ttl, max, 0, now)
}

// newTable is NewTable with a byte budget; zero selects 16 MiB.
func newTable(ttl time.Duration, maxKeys, maxBytes int, now func() time.Time) *Table {
	if ttl <= 0 {
		ttl = defaultTTL
	}
	if maxKeys <= 0 {
		maxKeys = defaultMaxKeys
	}
	if maxBytes <= 0 {
		maxBytes = defaultMaxBytes
	}
	if now == nil {
		now = time.Now
	}
	t := &Table{m: make(map[tableKey]*tableEntry), ttl: ttl, maxKeys: maxKeys, maxBytes: maxBytes, now: now}
	t.order.prev, t.order.next = &t.order, &t.order
	return t
}

// Add records a SYN. p.Data is the IP packet that s decodes, as Capturer passes it; the table
// keeps a copy of what it stores. The first SYN to each destination is stored whole and later ones
// (retransmissions) as their IP and TCP headers, without payload. Add drops a copy of a stored
// packet (the same bytes, at most a few milliseconds apart) and SYNs beyond 16 per connection.
// When the table is full, by entries or by bytes, Add evicts the oldest entries that no Take is
// waiting on; if that does not make room, it drops the SYN.
func (t *Table) Add(p Packet, s *SYN) { t.add(keyOf(s.Remote(), s.DstPort), p, s) }

// addOther is Add for a SYN that may have been for another host. Take does not find it, and it
// takes no place from the SYNs that Take finds.
func (t *Table) addOther(p Packet, s *SYN) {
	k := keyOf(s.Remote(), s.DstPort)
	k.other = true
	t.add(k, p, s)
}

func (t *Table) add(k tableKey, p Packet, s *SYN) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.expireLocked()
	e := t.m[k]
	if e != nil && len(e.pkts) > 0 {
		if len(e.pkts) >= maxPacketsPerKey || isCopy(e.pkts, p) {
			return
		}
		// A SYN to a destination that the entry has none of is no retransmission: it stays whole.
		if slices.Contains(e.dsts, s.Dst) {
			p.Data = headersOnly(p.Data, s)
		}
	}
	if !t.makeRoomLocked(e, len(p.Data)) {
		return
	}
	if e == nil {
		e = t.insertLocked(k)
	}
	p.Data = bytes.Clone(p.Data)
	if len(e.pkts) == 0 {
		close(e.ready)
	}
	e.pkts, e.dsts = append(e.pkts, p), append(e.dsts, s.Dst)
	e.bytes += len(p.Data)
	t.bytes += len(p.Data)
}

// Take removes and returns the SYNs of a connection. If none has arrived yet, it waits for the
// first one until ctx is done; the entry it waits on is neither evicted nor expired meanwhile.
func (t *Table) Take(ctx context.Context, remote netip.AddrPort, local uint16) []Packet {
	return t.take(ctx, nil, remote, local)
}

// take is Take that also stops waiting when stop is closed. Once ctx is done or stop is closed it
// returns the SYNs already stored without waiting.
func (t *Table) take(ctx context.Context, stop <-chan struct{}, remote netip.AddrPort, local uint16) []Packet {
	k := keyOf(remote, local)
	t.mu.Lock()
	e := t.m[k]
	if e == nil || len(e.pkts) == 0 {
		if isDone(ctx.Done()) || isDone(stop) {
			t.mu.Unlock()
			return nil
		}
		if e == nil {
			e = t.insertLocked(k)
		}
		e.waiters++
		t.mu.Unlock()
		select {
		case <-e.ready:
		case <-ctx.Done():
		case <-stop:
		}
		t.mu.Lock()
		e.waiters--
		if len(e.pkts) == 0 && e.waiters > 0 {
			t.mu.Unlock()
			return nil // another Take still waits for this SYN, in the same entry
		}
	}
	if t.m[k] == e {
		t.removeLocked(e)
	}
	pkts := e.pkts
	t.mu.Unlock()
	return pkts
}

// takeNow returns and forgets the SYNs stored under a key, without waiting.
func (t *Table) takeNow(k tableKey) []Packet {
	t.mu.Lock()
	defer t.mu.Unlock()
	e := t.m[k]
	if e == nil || len(e.pkts) == 0 {
		return nil
	}
	t.removeLocked(e)
	return e.pkts
}

// takeOther returns and forgets the SYNs that addOther stored for a client and that were sent to
// addr, or, when addr is the zero value, to the address that the last of them was sent to. It
// keeps them all when none was sent to addr.
func (t *Table) takeOther(remote netip.AddrPort, local uint16, addr netip.Addr) []Packet {
	k := keyOf(remote, local)
	k.other = true
	t.mu.Lock()
	defer t.mu.Unlock()
	e := t.m[k]
	if e == nil {
		return nil
	}
	var out []Packet
	if !addr.IsValid() && len(e.dsts) > 0 {
		addr = e.dsts[len(e.dsts)-1]
	}
	for i, dst := range e.dsts {
		if dst == addr {
			out = append(out, e.pkts[i])
		}
	}
	if len(out) > 0 {
		t.removeLocked(e)
	}
	return out
}

// Sweep drops entries older than the TTL, except those a Take is waiting on.
func (t *Table) Sweep() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.expireLocked()
}

// Len returns the number of pending entries.
func (t *Table) Len() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.m)
}

// Bytes returns the number of packet bytes the table holds.
func (t *Table) Bytes() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.bytes
}

// insertLocked adds an empty entry for k as the newest.
func (t *Table) insertLocked(k tableKey) *tableEntry {
	e := &tableEntry{key: k, created: t.now(), ready: make(chan struct{})}
	e.prev, e.next = t.order.prev, &t.order
	e.prev.next, t.order.prev = e, e
	t.m[k] = e
	return e
}

// removeLocked deletes an entry that is in the table.
func (t *Table) removeLocked(e *tableEntry) {
	delete(t.m, e.key)
	e.prev.next, e.next.prev = e.next, e.prev
	e.prev, e.next = nil, nil
	t.bytes -= e.bytes
}

// expireLocked drops entries older than the TTL, except those a Take is waiting on.
func (t *Table) expireLocked() {
	cutoff := t.now().Add(-t.ttl)
	for e := t.order.next; e != &t.order && e.created.Before(cutoff); {
		next := e.next
		if e.waiters == 0 {
			t.removeLocked(e)
		}
		e = next
	}
}

// makeRoomLocked evicts the oldest entries, other than e and those a Take is waiting on, until a
// new entry (when e is nil) and n more packet bytes fit. It reports whether they do.
func (t *Table) makeRoomLocked(e *tableEntry, n int) bool {
	if n > t.maxBytes {
		return false
	}
	for (e == nil && len(t.m) >= t.maxKeys) || t.bytes+n > t.maxBytes {
		if !t.evictOldestLocked(e) {
			return false
		}
	}
	return true
}

// evictOldestLocked removes the oldest entry other than keep that no Take is waiting on. It
// reports whether there was one.
func (t *Table) evictOldestLocked(keep *tableEntry) bool {
	for e := t.order.next; e != &t.order; e = e.next {
		if e != keep && e.waiters == 0 {
			t.removeLocked(e)
			return true
		}
	}
	return false
}

// isCopy reports whether p repeats a stored packet: the same bytes, as far as the stored packet
// keeps them, the same length on the wire, and at most dupWindow apart.
func isCopy(stored []Packet, p Packet) bool {
	for _, q := range stored {
		if d := p.At.Sub(q.At); d > dupWindow || d < -dupWindow {
			continue
		}
		if q.LinkType == p.LinkType && len(q.Data) <= len(p.Data) && wireLen(q) == wireLen(p) &&
			bytes.Equal(q.Data, p.Data[:len(q.Data)]) {
			return true
		}
	}
	return false
}

// headersOnly cuts the TCP payload off data, the IP packet that s decodes.
func headersOnly(data []byte, s *SYN) []byte {
	if n := len(s.Packet) - s.PayloadLen; s.PayloadLen > 0 && n >= 0 && n <= len(data) {
		return data[:n]
	}
	return data
}

// isDone reports whether c is closed; a nil channel never is.
func isDone(c <-chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}
