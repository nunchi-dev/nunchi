package stun

import (
	"crypto/tls"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"time"

	pionstun "github.com/pion/stun/v3"

	"github.com/nunchi-dev/nunchi/server/internal/probe"
)

// TURN over TCP and over TLS (RFC 5766, section 2.1; RFC 6062 is not needed, since nothing is
// relayed): a browser behind a network that blocks UDP still reaches the probe, as
// "turn:host:port?transport=tcp" or "turns:host:port?transport=tcp". On a stream, STUN messages
// follow one another, each its header and its length (RFC 5389, section 7.2.2). The probe reads
// them as it reads datagrams (recordingStream), records them with the stream's transport, and
// hands pion each message whole. Nothing else may come: ChannelData needs an allocation, which
// the probe never grants, so a stream that sends anything but STUN messages is closed.

// Stream is a listener of the probe for TURN over TCP or TLS.
type Stream struct {
	// Listener accepts the connections; Serve closes it.
	Listener net.Listener
	// TLS, when set, has the probe end TLS on each connection ("turns:"). Its certificate must name
	// the host of the URL that browsers get.
	TLS *tls.Config
	// Public is the address that clients send to, which is recorded as the probe address; the
	// listener's own address when it is not valid.
	Public netip.AddrPort
}

// Limits of the stream listeners. A page opens one connection to each TURN URL over TCP or TLS.
const (
	// maxStreams bounds the connections open at once on all stream listeners of an instance.
	maxStreams = 1024
	// maxStreamsPerNetwork bounds those of one client network (an IPv4 /24 or IPv6 /48).
	maxStreamsPerNetwork = 16
	// streamIdle is how long a connection may take to send its next message, the TLS handshake
	// included.
	streamIdle = 10 * time.Second
	// streamLifetime is how long a connection stays open at most: ICE gathering takes seconds.
	streamLifetime = time.Minute
)

// Transports of a record (Transaction.Transport, Auth.Transport): how the request reached the
// probe.
const (
	TransportUDP = "udp"
	TransportTCP = "tcp"
	TransportTLS = "tls"
)

// streamSlots counts the open connections, in all and by client network, and holds them, so that
// Serve closes those still open when it ends.
type streamSlots struct {
	mu    sync.Mutex
	total int
	by    map[netip.Prefix]int
	open  map[*recordingStream]struct{}
	ended bool
}

func (s *streamSlots) take(group netip.Prefix) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.total >= maxStreams || s.by[group] >= maxStreamsPerNetwork {
		return false
	}
	if s.by == nil {
		s.by = map[netip.Prefix]int{}
	}
	s.total++
	s.by[group]++
	return true
}

func (s *streamSlots) release(group netip.Prefix) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.total--
	if s.by[group]--; s.by[group] <= 0 {
		delete(s.by, group)
	}
}

// hold adds an accepted connection; it reports false once Serve has ended.
func (s *streamSlots) hold(c *recordingStream) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended {
		return false
	}
	if s.open == nil {
		s.open = map[*recordingStream]struct{}{}
	}
	s.open[c] = struct{}{}
	return true
}

func (s *streamSlots) drop(c *recordingStream) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.open, c)
}

// end closes the connections still open, and every one accepted after.
func (s *streamSlots) end() {
	s.mu.Lock()
	s.ended = true
	open := make([]*recordingStream, 0, len(s.open))
	for c := range s.open {
		open = append(open, c)
	}
	s.mu.Unlock()
	for _, c := range open {
		_ = c.Close()
	}
}

// streamListener is what pion accepts the connections of a Stream from.
type streamListener struct {
	net.Listener
	srv       *Server
	tls       *tls.Config
	label     string
	transport string
}

// Accept returns the next connection that the limits let in, wrapped to be recorded. pion stops
// listening at the first error, and nobody would learn it: an error that may pass is tried again
// with backoff, and the end of the listener ends Serve.
func (l *streamListener) Accept() (net.Conn, error) {
	for delay := 5 * time.Millisecond; ; {
		c, err := l.Listener.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				select {
				case l.srv.ended <- err:
				default:
				}
				return nil, err
			}
			l.srv.log.Warn("stun: accept", "instance", l.srv.cfg.Instance, "err", err, "retry", delay)
			time.Sleep(delay)
			delay = min(2*delay, time.Second)
			continue
		}
		delay = 5 * time.Millisecond
		group := probe.SourcePrefix(c.RemoteAddr())
		if !l.srv.streams.take(group) {
			_ = c.Close()
			continue
		}
		if l.tls != nil {
			c = tls.Server(c, l.tls)
		}
		rs := &recordingStream{Conn: c, srv: l.srv, label: l.label, transport: l.transport, group: group, ends: time.Now().Add(streamLifetime)}
		if !l.srv.streams.hold(rs) {
			_ = rs.Close()
			continue
		}
		return rs, nil
	}
}

// recordingStream sits between a TCP or TLS connection and the TURN server, as recordingConn does
// for a socket: it reads one STUN message at a time, records it, binds the TURN NONCE values to
// the client's address, and gives pion the message.
type recordingStream struct {
	net.Conn
	srv       *Server
	label     string
	transport string
	group     netip.Prefix
	ends      time.Time // of its lifetime
	pending   []byte    // what pion has not read yet of the last message
	closed    sync.Once
}

var (
	errNotSTUN = errors.New("stun: the stream carries something else than STUN messages")
	errNoRelay = errors.New("stun: the probe relays nothing")
)

// noRelay is the relay address generator of the stream listeners, which pion requires there. The
// quota handler refuses every allocation before pion would ask it for an address, so it gives
// none.
type noRelay struct{}

func (noRelay) Validate() error { return nil }

func (noRelay) AllocatePacketConn(string, int) (net.PacketConn, net.Addr, error) {
	return nil, nil, errNoRelay
}

func (noRelay) AllocateConn(string, int) (net.Conn, net.Addr, error) { return nil, nil, errNoRelay }

// stunHeader is the length of a STUN message's header.
const stunHeader = 20

// deadline is when the next message has to have come, or been sent: in streamIdle, and before the
// end of the connection's lifetime. Deadlines are on the wall clock, whatever Config.Now says.
func (c *recordingStream) deadline() time.Time {
	d := time.Now().Add(streamIdle)
	if c.ends.Before(d) {
		return c.ends
	}
	return d
}

func (c *recordingStream) Read(p []byte) (int, error) {
	for len(c.pending) == 0 {
		msg, err := c.next()
		if err != nil {
			return 0, err
		}
		c.pending = msg
	}
	n := copy(p, c.pending)
	c.pending = c.pending[n:]
	return n, nil
}

// next reads the next STUN message of the stream, and returns what pion is to get of it.
func (c *recordingStream) next() ([]byte, error) {
	for {
		if err := c.Conn.SetReadDeadline(c.deadline()); err != nil {
			return nil, err
		}
		var hdr [stunHeader]byte
		if _, err := io.ReadFull(c.Conn, hdr[:]); err != nil {
			return nil, err
		}
		length := int(binary.BigEndian.Uint16(hdr[2:4]))
		if hdr[0]&0xc0 != 0 || length%4 != 0 || len(hdr)+length >= maxMessage {
			return nil, errNotSTUN
		}
		b := make([]byte, len(hdr)+length)
		copy(b, hdr[:])
		if _, err := io.ReadFull(c.Conn, b[len(hdr):]); err != nil {
			return nil, err
		}
		if !pionstun.IsMessage(b) {
			return nil, errNotSTUN
		}
		if c.srv.rate.Count(c.group) > c.srv.cfg.MaxPerNetwork {
			continue // dropped unread, as a datagram is
		}
		src := c.Conn.RemoteAddr()
		if c.srv.nonces == nil {
			c.srv.receivedVia(c.label, c.transport, b, src)
			return b, nil
		}
		out, record := c.srv.nonces.inbound(b, c.label, src.String())
		if record {
			c.srv.receivedVia(c.label, c.transport, b, src)
		}
		return out, nil
	}
}

// Write takes one message of pion's, as its STUNConn writes them.
func (c *recordingStream) Write(b []byte) (int, error) {
	_ = c.Conn.SetWriteDeadline(c.deadline())
	if c.srv.nonces != nil {
		if out, ok := c.srv.nonces.outbound(b, c.label, c.Conn.RemoteAddr().String()); ok {
			if _, err := c.Conn.Write(out); err != nil {
				return 0, err
			}
			return len(b), nil
		}
	}
	return c.Conn.Write(b)
}

func (c *recordingStream) Close() error {
	err := c.Conn.Close()
	c.closed.Do(func() {
		c.srv.streams.drop(c)
		c.srv.streams.release(c.group)
	})
	return err
}
