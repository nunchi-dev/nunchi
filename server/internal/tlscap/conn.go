package tlscap

import (
	"net"
	"sync"
)

// Peek reads one ClientHello from conn (see ReadClientHello) and returns it together with a
// net.Conn that yields the consumed bytes again before reading from conn, so that it can be passed
// to tls.Server unchanged. The returned conn is usable on error as well: it replays every byte
// that was consumed, which Capture.Wire also holds.
//
// An error does not tell how crypto/tls will treat the connection. It refuses non-TLS traffic
// (ErrNotTLS) with its usual alert, but it may complete a handshake that Peek could not capture,
// for example when maxLen is below DefaultMaxClientHello, when the records exceed the bound on
// Capture.Wire, or when a later crypto/tls accepts more than the release tlscap was aligned with.
// The replay then holds at most that bound, and crypto/tls reads the rest of the stream from
// conn itself. The caller sets read deadlines on conn.
func Peek(conn net.Conn, maxLen int) (*Capture, net.Conn, error) {
	capture, err := ReadClientHello(conn, maxLen)
	return capture, NewReplayConn(conn, capture.Wire), err
}

// ReplayConn is a net.Conn whose first reads return a prefix that was already consumed from the
// underlying connection.
type ReplayConn struct {
	net.Conn
	mu     sync.Mutex
	prefix []byte
}

// NewReplayConn returns a conn that reads prefix before reading from conn.
func NewReplayConn(conn net.Conn, prefix []byte) *ReplayConn {
	return &ReplayConn{Conn: conn, prefix: prefix}
}

// Read returns buffered bytes first, then reads from the underlying connection.
func (c *ReplayConn) Read(p []byte) (int, error) {
	c.mu.Lock()
	if len(c.prefix) > 0 {
		n := copy(p, c.prefix)
		c.prefix = c.prefix[n:]
		if len(c.prefix) == 0 {
			c.prefix = nil
		}
		c.mu.Unlock()
		return n, nil
	}
	c.mu.Unlock()
	return c.Conn.Read(p)
}

// NetConn returns the underlying connection.
func (c *ReplayConn) NetConn() net.Conn { return c.Conn }
