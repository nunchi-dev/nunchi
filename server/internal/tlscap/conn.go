package tlscap

import (
	"net"
	"sync"
)

// Peek reads one ClientHello from conn (see ReadClientHello) and returns it together with a
// net.Conn that replays Capture.Wire before reading from conn, so that it can be passed to
// tls.Server unchanged. Wire holds the consumed bytes without the warning alerts that crypto/tls
// has dropped and stopped counting, so crypto/tls treats the returned conn as it would treat conn.
// The returned conn is usable on error as well.
//
// An error does not tell how crypto/tls will treat the connection. It refuses non-TLS traffic
// (ErrNotTLS) with its usual alert, but it may complete a handshake that Peek could not capture,
// for example when maxLen is below DefaultMaxClientHello or when a later crypto/tls accepts more
// than the release tlscap was aligned with. The caller sets read deadlines on conn.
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
