package quiccap

import (
	"context"
	"net/http"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// connection is a connection that is served. It is closed when it has had no request under way for
// a while, as the connections over TCP are. http3.Server has an idle timeout of its own, but that
// counts the streams that are open, and a client can leave one open whose request it never sends.
type connection struct {
	conn *quic.Conn
	idle time.Duration

	mu     sync.Mutex
	active int // requests under way
	timer  *time.Timer
}

type connectionKey struct{}

// watch starts to watch a connection.
func (s *Server) watch(conn *quic.Conn) *connection {
	c := &connection{conn: conn, idle: s.cfg.IdleTimeout}
	c.mu.Lock()
	c.timer = time.AfterFunc(c.idle, c.closeIdle)
	c.mu.Unlock()
	s.mu.Lock()
	s.open[c] = struct{}{}
	s.mu.Unlock()
	context.AfterFunc(conn.Context(), func() {
		c.timer.Stop()
		s.mu.Lock()
		delete(s.open, c)
		s.mu.Unlock()
	})
	return c
}

// begin and end are called around each request.
func (c *connection) begin() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.active++
	c.timer.Stop()
}

func (c *connection) end() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.active--; c.active == 0 {
		c.timer.Reset(c.idle)
	}
}

// closeIdle closes the connection if it has no request under way.
func (c *connection) closeIdle() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.active == 0 {
		_ = c.conn.CloseWithError(quic.ApplicationErrorCode(http3.ErrCodeNoError), "")
	}
}

// closeIdle closes the connections that have no request under way.
func (s *Server) closeIdle() {
	s.mu.Lock()
	open := make([]*connection, 0, len(s.open))
	for c := range s.open {
		open = append(open, c)
	}
	s.mu.Unlock()
	for _, c := range open {
		c.closeIdle()
	}
}

// serveRequest is the handler of every request: what net/http does for a request over TCP and
// http3 does not.
func (s *Server) serveRequest(w http.ResponseWriter, r *http.Request) {
	c, ok := r.Context().Value(connectionKey{}).(*connection)
	if _, known := store.ConnIDFrom(r.Context()); !ok || !known {
		http.Error(w, "the connection is not recorded", http.StatusServiceUnavailable)
		return
	}
	c.begin()
	defer c.end()
	deadline := time.Now().Add(s.cfg.RequestTimeout)
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(deadline)
	_ = rc.SetWriteDeadline(deadline)
	s.handler.ServeHTTP(w, r)
}
