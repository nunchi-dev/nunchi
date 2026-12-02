package syncap

import (
	"context"
	"errors"
	"log/slog"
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
	// Interface restricts capture to one interface ("" captures on all interfaces). A SYN that
	// passes several devices on the way in (a bond's slave and the bond, a VLAN's parent and the
	// VLAN, a bridge port and the bridge) is recorded once.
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
	// Logger receives the failures and recoveries of the capture socket (default: discarded).
	Logger *slog.Logger
}

// Linux packet types (linux/if_packet.h): what the kernel tells a packet socket about where each
// packet was going. They are named here rather than taken from x/sys/unix so that the capture
// logic builds and is tested on every system; capture_linux.go checks them against the kernel's.
const (
	packetHost      = 0 // addressed to this host
	packetBroadcast = 1
	packetMulticast = 2
	packetOtherHost = 3 // addressed to another host, seen by an interface in promiscuous mode
	packetOutgoing  = 4 // sent by this host
)

// forThisHost reports whether a packet of the given type can be a SYN to this server. SYNs to
// other hosts (which a bridge port in promiscuous mode sees), broadcast and multicast frames and
// the host's own outgoing packets cannot.
func forThisHost(pkttype uint8) bool { return pkttype == packetHost }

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
	cfg        Config
	table      *Table
	log        *slog.Logger
	open       func() (source, error) // opens a new socket after the current one failed
	minBackoff time.Duration          // between attempts to reopen the socket
	maxBackoff time.Duration
	closed     chan struct{} // closed by Close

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
		cfg:        cfg,
		table:      newTable(cfg.TTL, cfg.MaxPending, cfg.MaxBytes, nil),
		log:        log,
		open:       func() (source, error) { return openSource(cfg) },
		minBackoff: 100 * time.Millisecond,
		maxBackoff: 5 * time.Second,
		closed:     make(chan struct{}),
		src:        src,
		live:       make(chan struct{}),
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

// record keeps pkt if it is a SYN addressed to this host.
func (c *Capturer) record(pkt []byte, info packetInfo) {
	if !forThisHost(info.pkttype) {
		return
	}
	s, err := ParseSYN(pkt)
	if err != nil || !s.IsSYN() {
		return
	}
	at := info.at
	if at.IsZero() {
		at = time.Now().UTC()
	}
	c.table.Add(Packet{LinkType: LinkTypeRaw, Data: s.Packet, At: at}, s)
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
