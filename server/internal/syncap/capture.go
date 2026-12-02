package syncap

import (
	"context"
	"errors"
	"net/netip"
	"sync"
	"time"
)

// ErrUnsupported is returned by Open on systems without packet sockets (everything but Linux).
var ErrUnsupported = errors.New("syncap: SYN capture is only supported on Linux")

// errTimeout is returned by a source read that timed out; Run then checks its context.
var errTimeout = errors.New("syncap: read timeout")

// Config configures a Capturer.
type Config struct {
	// Interface restricts capture to one interface ("" captures on all interfaces).
	Interface string
	// Ports are the local ports to watch; empty watches every port.
	Ports []uint16
	// SnapLen is the most bytes kept per packet (default 2048).
	SnapLen int
	// TTL is how long a SYN waits for its connection to be accepted (default 30 s).
	TTL time.Duration
	// MaxPending bounds the number of pending SYNs (default 65536); older entries are evicted.
	MaxPending int
}

// source delivers raw IP packets; implemented per operating system.
type source interface {
	// read fills buf and reports whether the packet was sent by this host.
	read(buf []byte) (n int, outgoing bool, err error)
	close() error
}

// Capturer reads SYN packets and keeps them until Lookup claims them.
type Capturer struct {
	cfg   Config
	src   source
	table *Table

	mu      sync.Mutex
	running bool
	stopped bool
}

// Open starts a packet socket for SYN capture. It returns ErrUnsupported outside Linux and a
// permission error without CAP_NET_RAW.
func Open(cfg Config) (*Capturer, error) {
	if cfg.SnapLen <= 0 {
		cfg.SnapLen = 2048
	}
	src, err := openSource(cfg)
	if err != nil {
		return nil, err
	}
	return &Capturer{cfg: cfg, src: src, table: NewTable(cfg.TTL, cfg.MaxPending, nil)}, nil
}

// Run reads packets until ctx is cancelled or the capturer is closed, then closes the socket.
// The socket is closed by the reading goroutine itself, after a read timeout, so that its file
// descriptor can never be reused under a blocked read.
func (c *Capturer) Run(ctx context.Context) error {
	c.mu.Lock()
	if c.stopped || c.running {
		c.mu.Unlock()
		return errors.New("syncap: capturer closed or already running")
	}
	c.running = true
	c.mu.Unlock()
	defer c.src.close()

	buf := make([]byte, c.cfg.SnapLen)
	for {
		c.mu.Lock()
		stopped := c.stopped
		c.mu.Unlock()
		if stopped || ctx.Err() != nil {
			return nil
		}
		n, outgoing, err := c.src.read(buf)
		if errors.Is(err, errTimeout) {
			c.table.Sweep()
			continue
		}
		if err != nil {
			return err
		}
		if outgoing {
			continue
		}
		pkt := append([]byte(nil), buf[:n]...)
		s, err := ParseSYN(pkt)
		if err != nil || !s.IsSYN() {
			continue
		}
		c.table.Add(Packet{LinkType: LinkTypeRaw, Data: s.Packet, At: time.Now().UTC()}, s)
	}
}

// Lookup returns the SYN packets (retransmissions included) of the connection from remote to
// localPort, waiting until ctx is done if they have not been read yet.
func (c *Capturer) Lookup(ctx context.Context, remote netip.AddrPort, localPort uint16) []Packet {
	return c.table.Take(ctx, remote, localPort)
}

// Close stops the capture. A running Run returns within one read timeout and closes the socket.
func (c *Capturer) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.stopped = true
	if !c.running {
		return c.src.close()
	}
	return nil
}

type tableKey struct {
	addr  netip.Addr
	port  uint16
	local uint16
}

type tableEntry struct {
	pkts    []Packet
	created time.Time
	ready   chan struct{} // closed when the first packet arrives
}

// Table holds SYNs keyed by (client address, client port, local port) until the connection is
// accepted (plan §6.2).
type Table struct {
	mu   sync.Mutex
	m    map[tableKey]*tableEntry
	ttl  time.Duration
	max  int
	now  func() time.Time
	adds int
}

// NewTable returns a table; zero values select a 30 s TTL and 65536 entries.
func NewTable(ttl time.Duration, max int, now func() time.Time) *Table {
	if ttl <= 0 {
		ttl = 30 * time.Second
	}
	if max <= 0 {
		max = 65536
	}
	if now == nil {
		now = time.Now
	}
	return &Table{m: make(map[tableKey]*tableEntry), ttl: ttl, max: max, now: now}
}

func keyOf(remote netip.AddrPort, local uint16) tableKey {
	return tableKey{addr: remote.Addr().Unmap(), port: remote.Port(), local: local}
}

// Add records a SYN.
func (t *Table) Add(p Packet, s *SYN) {
	k := keyOf(netip.AddrPortFrom(s.Src, s.SrcPort), s.DstPort)
	t.mu.Lock()
	defer t.mu.Unlock()
	e, ok := t.m[k]
	if !ok {
		if len(t.m) >= t.max {
			t.sweepLocked(true)
		}
		e = &tableEntry{created: t.now(), ready: make(chan struct{})}
		t.m[k] = e
	}
	if len(e.pkts) == 0 {
		close(e.ready)
	}
	if len(e.pkts) < 16 { // retransmissions; a flood of identical SYNs adds nothing
		e.pkts = append(e.pkts, p)
	}
	t.adds++
	if t.adds%1024 == 0 {
		t.sweepLocked(false)
	}
}

// Take removes and returns the SYNs of a connection, waiting for them until ctx is done.
func (t *Table) Take(ctx context.Context, remote netip.AddrPort, local uint16) []Packet {
	k := keyOf(remote, local)
	t.mu.Lock()
	e, ok := t.m[k]
	if !ok {
		e = &tableEntry{created: t.now(), ready: make(chan struct{})}
		t.m[k] = e
	}
	t.mu.Unlock()
	select {
	case <-e.ready:
	case <-ctx.Done():
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.m[k] == e {
		delete(t.m, k)
	}
	return e.pkts
}

// Sweep drops entries older than the TTL.
func (t *Table) Sweep() {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.sweepLocked(false)
}

func (t *Table) sweepLocked(force bool) {
	cutoff := t.now().Add(-t.ttl)
	for k, e := range t.m {
		if e.created.Before(cutoff) {
			delete(t.m, k)
		}
	}
	if force && len(t.m) >= t.max { // still full: evict the oldest tenth
		var oldest []tableKey
		for k := range t.m {
			oldest = append(oldest, k)
		}
		for i := 0; i < len(oldest) && len(t.m) > t.max*9/10; i++ {
			delete(t.m, oldest[i])
		}
	}
}

// Len returns the number of pending entries.
func (t *Table) Len() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.m)
}
