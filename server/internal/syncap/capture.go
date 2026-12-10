package syncap

import (
	"context"
	"errors"
	"log/slog"
	"net"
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
	//
	// Bound to no interface, the socket sees a SYN on every device it passes on the way in (a
	// bond's slave and the bond, a VLAN's parent and the VLAN, a bridge port and the bridge). The
	// capture keeps one copy of those that the kernel marks as addressed to this host, that is,
	// sent to the MAC address of the device they are seen on.
	//
	// Bound to one interface, the socket sees only that device's copy. A bridge port, a macvlan's
	// lower device or a VLAN's parent marks a frame sent to its upper device's MAC address, when
	// that differs from its own, as addressed to another host, so a bound capture keeps those SYNs
	// too, if they are sent to one of the host's addresses. It drops the SYNs to other hosts that
	// the interface sees in promiscuous mode, such as those to the guests behind a bridge port. It
	// lists the host's addresses when such a SYN is sent to none of those it listed before, at most
	// every 5 s unless it reopened its socket since, so a SYN to an address added to the host in
	// the last 5 s can be dropped. An address that the host takes without holding it, by a local
	// route or by DNAT, is not listed, so on such a device a capture keeps no SYN sent to it.
	// Binding to the device that holds the server's address, or to none, is preferable. A bound
	// capture that has dropped 100 broadcast or multicast SYNs before keeping any warns once on
	// Logger, and one that has dropped 100 SYNs sent to addresses that the host does not hold
	// says so there once.
	Interface string
	// Ports are the local ports to watch; empty watches every port.
	Ports []uint16
	// SnapLen is the most bytes kept per packet (default 2048).
	SnapLen int
	// TTL is how long a SYN waits for its connection to be accepted (default 30 s).
	TTL time.Duration
	// MaxPending bounds the number of pending SYNs (default 65536). When it is reached, the
	// oldest are evicted first, but never one that a Lookup is waiting for.
	MaxPending int
	// MaxBytes bounds the packet bytes that pending SYNs hold (default 16 MiB), evicting like
	// MaxPending. The first SYN of a connection is kept whole and its retransmissions as their IP
	// and TCP headers only.
	MaxBytes int
	// Logger receives the failures and recoveries of the capture socket, the failures of a bound
	// capture to list the host's addresses and its warning when it keeps no SYN (default:
	// discarded).
	Logger *slog.Logger
}

// Linux packet types (linux/if_packet.h): what the kernel tells a packet socket about where each
// packet was going. They are named here rather than taken from x/sys/unix so that the capture
// logic builds and is tested on every system; capture_linux.go checks them against the kernel's.
const (
	packetHost      = 0 // addressed to this host
	packetBroadcast = 1
	packetMulticast = 2
	packetOtherHost = 3 // addressed to another MAC address (another host's, or an upper device's)
	packetOutgoing  = 4 // sent by this host
)

// keepsType reports whether a capture bound to one interface, or to none, keeps a packet of the
// given type (see Config.Interface). Unbound, it keeps only the packets addressed to this host:
// the copies of a SYN on the devices below the one it was sent to (a bridge port, a macvlan's
// lower device, a VLAN's parent) are marked as addressed to another host, as are the SYNs to
// other hosts that interfaces in promiscuous mode see. Bound, it sees no other copy, so it keeps
// those too, if they are sent to one of the host's addresses (record). Broadcast and multicast
// frames and the host's own outgoing packets are never kept.
func keepsType(pkttype uint8, bound bool) bool {
	return pkttype == packetHost || (bound && pkttype == packetOtherHost)
}

// dropsBeforeWarning is how many broadcast or multicast SYNs a capture bound to one interface
// drops, without keeping any SYN, before it warns that clients may connect through another
// interface. A capture logs after as many SYNs to other addresses (noteOther).
const dropsBeforeWarning = 100

// source delivers raw IP packets; implemented per operating system.
type source interface {
	// read fills buf with one packet. It returns errTimeout when none arrived in time.
	read(buf []byte) (packetInfo, error)
	close() error
}

// packetInfo describes a packet that a source read.
type packetInfo struct {
	n       int       // bytes read into the buffer
	pkttype uint8     // packetHost, packetOutgoing, ...
	at      time.Time // the kernel's receive time; zero if the source has none
}

// Capturer reads SYN packets and keeps them until Lookup claims them.
type Capturer struct {
	cfg         Config
	table       *Table
	log         *slog.Logger
	open        func() (source, error)       // opens a new socket after the current one failed
	hostAddrs   func() ([]netip.Addr, error) // lists the host's addresses (interfaceAddrs)
	addrsMaxAge time.Duration                // how often at most isLocal lists them again
	minBackoff  time.Duration                // between attempts to reopen the socket
	maxBackoff  time.Duration
	closed      chan struct{} // closed by Close

	// Run's goroutine alone uses the fields below. A capture bound to one interface lists the
	// host's addresses in local (isLocal) at localAt; the zero time lets it list them again without
	// waiting for addrsMaxAge. localFailed reports that the last listing failed.
	local       map[netip.Addr]bool
	localAt     time.Time
	localFailed bool

	// Until a capture bound to one interface keeps a SYN, it counts the broadcast and multicast
	// SYNs it drops, in all and by packet type, up to dropsBeforeWarning (noteDropped).
	keptAny  bool
	drops    int
	dropType [packetMulticast + 1]int
	others   int // SYNs to addresses that the host does not hold, likewise (noteOther)

	mu      sync.Mutex
	src     source // the socket, until Run takes it over
	running bool
	stopped bool          // Close was called or Run returned
	down    bool          // the socket failed and Run is reopening it
	live    chan struct{} // closed while stopped or down, so that Lookup does not wait
}

// Open starts a packet socket for SYN capture. It returns ErrUnsupported outside Linux and a
// permission error without CAP_NET_RAW.
func Open(cfg Config) (*Capturer, error) {
	return openWith(cfg, openSource)
}

// openWith is Open with the function that opens a socket as a parameter, for tests.
func openWith(cfg Config, openSource func(Config) (source, error)) (*Capturer, error) {
	if cfg.SnapLen <= 0 {
		cfg.SnapLen = 2048
	}
	src, err := openSource(cfg)
	if err != nil {
		return nil, err
	}
	log := cfg.Logger
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Capturer{
		cfg:         cfg,
		table:       newTable(cfg.TTL, cfg.MaxPending, cfg.MaxBytes, nil),
		log:         log,
		open:        func() (source, error) { return openSource(cfg) },
		hostAddrs:   interfaceAddrs,
		addrsMaxAge: 5 * time.Second,
		minBackoff:  100 * time.Millisecond,
		maxBackoff:  5 * time.Second,
		closed:      make(chan struct{}),
		src:         src,
		live:        make(chan struct{}),
	}, nil
}

// Run reads packets until ctx is cancelled or the capturer is closed, then closes the socket. It
// returns an error only when the capturer is already closed or running.
//
// When a read fails, for example with ENETDOWN after the interface the socket is bound to went
// down, Run closes the socket and opens a new one, waiting 100 ms before the first attempt and
// twice as long before each next one, up to 5 s. Lookup does not wait for SYNs meanwhile.
//
// The socket is closed by the reading goroutine itself, after a read timeout, so that its file
// descriptor can never be reused under a blocked read.
func (c *Capturer) Run(ctx context.Context) error {
	c.mu.Lock()
	if c.stopped || c.running {
		c.mu.Unlock()
		return errors.New("syncap: capturer closed or already running")
	}
	c.running = true
	src := c.src
	c.src = nil
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.setStateLocked(c.down, true)
		c.mu.Unlock()
		if src != nil {
			src.close()
		}
	}()

	buf := make([]byte, c.cfg.SnapLen)
	var backoff time.Duration // zero while the socket works
	for {
		if ctx.Err() != nil || isDone(c.closed) {
			return nil
		}
		info, err := src.read(buf)
		if err != nil && !errors.Is(err, errTimeout) {
			if backoff == 0 {
				c.log.Warn("SYN capture failed, reopening the socket", "err", err)
			}
			backoff = min(max(2*backoff, c.minBackoff), c.maxBackoff)
			c.setDown(true)
			src.close()
			if src = c.reopen(ctx, &backoff); src == nil {
				return nil
			}
			c.localAt = time.Time{} // the host's addresses may have changed meanwhile
			continue
		}
		if backoff != 0 {
			c.log.Info("SYN capture resumed")
			backoff = 0
		}
		if err != nil {
			c.table.Sweep()
			continue
		}
		c.record(buf[:info.n], info)
	}
}

// record keeps pkt if it is a SYN of a type that the capture keeps (keepsType) and, when the
// kernel marked it as addressed to another host, sent to one of the host's addresses. Lookup
// tells SYNs apart only by client address and port and local port, so a SYN from the same client
// address and port to the same port on another host would otherwise be taken for the server's.
func (c *Capturer) record(pkt []byte, info packetInfo) {
	bound := c.cfg.Interface != ""
	if !keepsType(info.pkttype, bound) {
		if bound {
			c.noteDropped(info.pkttype)
		}
		return
	}
	s, err := ParseSYN(pkt)
	if err != nil || !s.IsSYN() {
		return
	}
	if info.pkttype == packetOtherHost && !c.isLocal(s.Dst) {
		c.noteOther(s.Dst)
		return
	}
	c.keptAny = true
	at := info.at
	if at.IsZero() {
		at = time.Now().UTC()
	}
	c.table.Add(Packet{LinkType: LinkTypeRaw, Data: s.Packet, At: at}, s)
}

// isLocal reports whether addr is one of the host's addresses. When addr is none of those listed,
// it lists them again unless it did less than addrsMaxAge ago on the current socket, so that an
// address added to the host since is found.
func (c *Capturer) isLocal(addr netip.Addr) bool {
	if !c.local[addr] && time.Since(c.localAt) >= c.addrsMaxAge {
		c.listLocal()
	}
	return c.local[addr]
}

// listLocal lists the host's addresses in local. When that fails, it keeps the addresses listed
// before and warns, once until a listing succeeds again.
func (c *Capturer) listLocal() {
	c.localAt = time.Now()
	addrs, err := c.hostAddrs()
	if err != nil {
		if !c.localFailed {
			c.log.Warn("SYN capture could not list the host's addresses", "err", err)
		}
		c.localFailed = true
		return
	}
	c.localFailed = false
	c.local = make(map[netip.Addr]bool, len(addrs))
	for _, a := range addrs {
		c.local[a] = true
	}
}

// interfaceAddrs lists the addresses of the host's interfaces, those of IPv4 in their 4-byte form
// as ParseSYN decodes a destination (net.InterfaceAddrs returns them in 16 bytes).
func interfaceAddrs() ([]netip.Addr, error) {
	ifaddrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	addrs := make([]netip.Addr, 0, len(ifaddrs))
	for _, a := range ifaddrs {
		if n, ok := a.(*net.IPNet); ok {
			if addr, ok := netip.AddrFromSlice(n.IP); ok {
				addrs = append(addrs, addr.Unmap())
			}
		}
	}
	return addrs, nil
}

// noteDropped counts a SYN that a capture bound to one interface dropped for its packet type, if
// it is a broadcast or multicast one. Once it has counted dropsBeforeWarning of them without
// keeping any SYN, it warns, once, that clients may connect through another interface. The
// host's own outgoing SYNs are not counted: those to a watched port on another host leave through
// the interface that clients connect through as well.
func (c *Capturer) noteDropped(pkttype uint8) {
	if (pkttype != packetBroadcast && pkttype != packetMulticast) || c.keptAny || c.drops >= dropsBeforeWarning {
		return
	}
	c.drops++
	c.dropType[pkttype]++
	if c.drops == dropsBeforeWarning {
		c.log.Warn("SYN capture kept none of the SYNs it read on its interface; capture on the one that holds the server's address, or on all",
			"interface", c.cfg.Interface, "read", c.drops,
			"broadcast", c.dropType[packetBroadcast], "multicast", c.dropType[packetMulticast])
	}
}

// noteOther counts a SYN that a capture bound to one interface dropped because the host does not
// hold the address it was sent to. Once it has counted dropsBeforeWarning of them without keeping
// any SYN, it says so, once. That is no warning: an interface in promiscuous mode shows the SYNs
// to other hosts, and they may come before the server's first. But it also drops those to an
// address that the host takes by a local route or by DNAT, and nothing else would tell.
func (c *Capturer) noteOther(dst netip.Addr) {
	if c.keptAny || c.others >= dropsBeforeWarning {
		return
	}
	c.others++
	if c.others == dropsBeforeWarning {
		c.log.Info("SYN capture kept none of the SYNs it read on its interface, which were sent to addresses that this host does not hold; if it takes connections to them, capture on all interfaces",
			"interface", c.cfg.Interface, "read", c.others, "latest", dst)
	}
}

// reopen opens a new socket, waiting *backoff before each attempt and doubling it after each
// failure. It returns nil if ctx is done or the capturer is closed first.
func (c *Capturer) reopen(ctx context.Context, backoff *time.Duration) source {
	for c.sleep(ctx, *backoff) {
		src, err := c.open()
		if err == nil {
			c.setDown(false)
			return src
		}
		c.log.Debug("reopening the SYN capture socket failed", "err", err)
		*backoff = min(2*(*backoff), c.maxBackoff)
	}
	return nil
}

// sleep waits for d. It reports false if ctx is done or the capturer is closed first.
func (c *Capturer) sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-ctx.Done():
		return false
	case <-c.closed:
		return false
	}
}

func (c *Capturer) setDown(down bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.setStateLocked(down, c.stopped)
}

// setStateLocked records whether the socket is down and whether capture has stopped. The live
// channel is open only while neither holds; closing it wakes the Lookups that wait for a SYN.
func (c *Capturer) setStateLocked(down, stopped bool) {
	wasLive := !c.down && !c.stopped
	c.down, c.stopped = down, stopped
	live := !down && !stopped
	switch {
	case wasLive && !live:
		close(c.live)
	case !wasLive && live:
		c.live = make(chan struct{})
	}
}

// Lookup returns the SYN packets (retransmissions included) of the connection from remote to
// localPort, waiting until ctx is done if they have not been read yet. While capture is stopped
// or its socket is being reopened, Lookup does not wait: it returns at once with the packets
// captured before, if any.
func (c *Capturer) Lookup(ctx context.Context, remote netip.AddrPort, localPort uint16) []Packet {
	c.mu.Lock()
	live := c.live
	c.mu.Unlock()
	return c.table.take(ctx, live, remote, localPort)
}

// Close stops the capture. A running Run returns within one read timeout and closes the socket.
func (c *Capturer) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !isDone(c.closed) {
		close(c.closed)
	}
	c.setStateLocked(c.down, true)
	if c.running || c.src == nil {
		return nil
	}
	src := c.src
	c.src = nil
	return src.close()
}
