package replay

import (
	"bytes"
	"io"
	"net"
	"os"
	"sync"
	"time"
)

// Conn is a virtual server-side net.Conn that replays a flow's client bytes. Each Read returns at
// most one captured segment, so a capture module sees the same read boundaries as on the wire
// (a ClientHello split across segments stays split). What the server writes is recorded.
type Conn struct {
	flow *Flow

	mu       sync.Mutex
	chunks   [][]byte
	pending  []byte
	written  bytes.Buffer
	closed   bool
	closedCh chan struct{}
	deadline time.Time
	// rearm is closed and replaced whenever the read deadline changes, so that a blocked Read
	// re-evaluates it: net.Conn deadlines apply to pending reads too, and net/http relies on it.
	rearm chan struct{}
	// holdOpen makes Read block after the last byte (until Close or the read deadline) instead
	// of returning io.EOF, like a client that keeps its connection idle.
	holdOpen bool
	onClose  func()
}

// NewConn returns a Conn over flow. With holdOpen, an exhausted stream blocks instead of
// signalling end of stream.
func NewConn(flow *Flow, holdOpen bool) *Conn {
	return &Conn{
		flow: flow, chunks: flow.Chunks, closedCh: make(chan struct{}), rearm: make(chan struct{}),
		holdOpen: holdOpen,
	}
}

// Read implements net.Conn. Like a socket's, it fails with os.ErrDeadlineExceeded once the read
// deadline has passed, and a Read blocked on a hold-open connection returns as soon as the
// deadline passes, is moved into the past, or the connection is closed.
func (c *Conn) Read(p []byte) (int, error) {
	for {
		c.mu.Lock()
		if c.closed {
			c.mu.Unlock()
			return 0, net.ErrClosed
		}
		deadline, rearm := c.deadline, c.rearm
		if !deadline.IsZero() && !time.Now().Before(deadline) {
			c.mu.Unlock()
			return 0, os.ErrDeadlineExceeded
		}
		if len(c.pending) == 0 && len(c.chunks) > 0 {
			c.pending, c.chunks = c.chunks[0], c.chunks[1:]
		}
		if len(c.pending) > 0 {
			n := copy(p, c.pending)
			c.pending = c.pending[n:]
			c.mu.Unlock()
			return n, nil
		}
		hold := c.holdOpen
		c.mu.Unlock()
		if !hold {
			return 0, io.EOF
		}
		if err := c.park(deadline, rearm); err != nil {
			return 0, err
		}
	}
}

// park blocks until the connection closes, the deadline passes, or the deadline changes (nil: look
// again).
func (c *Conn) park(deadline time.Time, rearm <-chan struct{}) error {
	var timeout <-chan time.Time
	if !deadline.IsZero() {
		timer := time.NewTimer(time.Until(deadline))
		defer timer.Stop()
		timeout = timer.C
	}
	select {
	case <-c.closedCh:
		return net.ErrClosed
	case <-timeout:
		return os.ErrDeadlineExceeded
	case <-rearm:
		return nil
	}
}

// Write implements net.Conn; the bytes are recorded, not sent anywhere.
func (c *Conn) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return 0, net.ErrClosed
	}
	return c.written.Write(p)
}

// Close implements net.Conn.
func (c *Conn) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	close(c.closedCh)
	onClose := c.onClose
	c.mu.Unlock()
	if onClose != nil {
		onClose()
	}
	return nil
}

// Written returns what the server wrote to the connection.
func (c *Conn) Written() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return bytes.Clone(c.written.Bytes())
}

// Consumed reports whether the server read every client byte.
func (c *Conn) Consumed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.pending) == 0 && len(c.chunks) == 0
}

// Flow returns the replayed flow.
func (c *Conn) Flow() *Flow { return c.flow }

// LocalAddr is the captured server address.
func (c *Conn) LocalAddr() net.Addr { return net.TCPAddrFromAddrPort(c.flow.Server) }

// RemoteAddr is the captured client address, so 4-tuple correlation (SYN capture) works.
func (c *Conn) RemoteAddr() net.Addr { return net.TCPAddrFromAddrPort(c.flow.Client) }

// SetDeadline implements net.Conn.
func (c *Conn) SetDeadline(t time.Time) error { return c.SetReadDeadline(t) }

// SetReadDeadline implements net.Conn. It applies to a Read that is already blocked as well.
func (c *Conn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.deadline = t
	close(c.rearm)
	c.rearm = make(chan struct{})
	return nil
}

// SetWriteDeadline implements net.Conn; writes never block.
func (c *Conn) SetWriteDeadline(time.Time) error { return nil }

// Listener is a virtual net.Listener that hands out replayed connections in capture order.
type Listener struct {
	addr     net.Addr
	conns    chan *Conn
	closed   chan struct{}
	once     sync.Once
	pending  sync.WaitGroup
	accepted []*Conn
	mu       sync.Mutex
}

// NewListener returns a listener that accepts one Conn per flow, then blocks until Close.
func NewListener(flows []Flow, holdOpen bool) *Listener {
	l := &Listener{conns: make(chan *Conn, len(flows)), closed: make(chan struct{})}
	l.addr = &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)}
	if len(flows) > 0 {
		l.addr = net.TCPAddrFromAddrPort(flows[0].Server)
	}
	for i := range flows {
		conn := NewConn(&flows[i], holdOpen)
		l.pending.Add(1)
		var once sync.Once
		conn.onClose = func() { once.Do(l.pending.Done) }
		l.conns <- conn
	}
	return l
}

// Accept implements net.Listener.
func (l *Listener) Accept() (net.Conn, error) {
	select {
	case <-l.closed:
		return nil, net.ErrClosed
	default:
	}
	select {
	case conn := <-l.conns:
		l.mu.Lock()
		l.accepted = append(l.accepted, conn)
		l.mu.Unlock()
		return conn, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

// Close implements net.Listener. Connections not yet accepted are closed too.
func (l *Listener) Close() error {
	l.once.Do(func() {
		close(l.closed)
		for {
			select {
			case conn := <-l.conns:
				_ = conn.Close()
			default:
				return
			}
		}
	})
	return nil
}

// Addr implements net.Listener: the captured server address.
func (l *Listener) Addr() net.Addr { return l.addr }

// Done is closed once every replayed connection has been closed by the server.
func (l *Listener) Done() <-chan struct{} {
	done := make(chan struct{})
	go func() {
		l.pending.Wait()
		close(done)
	}()
	return done
}

// Accepted returns the connections handed out so far.
func (l *Listener) Accepted() []*Conn {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]*Conn(nil), l.accepted...)
}
