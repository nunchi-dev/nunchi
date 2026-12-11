package quiccap

import (
	"context"
	"net/http"
	"strings"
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
	// h3 serves this connection alone, since http3 ends connections by the server: its Shutdown
	// tells the client to send no more requests (GOAWAY), and lets those under way end.
	h3             *http3.Server
	idle, retireIn time.Duration

	mu     sync.Mutex
	active int       // requests under way
	ended  time.Time // when the last one did
	timer  *time.Timer

	retireOnce sync.Once
}

type connectionKey struct{}

// serveConn records a connection, whose handshake is complete, and serves it until it ends.
func (s *Server) serveConn(conn *quic.Conn) {
	defer conn.CloseWithError(quic.ApplicationErrorCode(http3.ErrCodeNoError), "")
	id := s.record(conn)
	c := &connection{conn: conn, idle: s.cfg.IdleTimeout, retireIn: s.cfg.RequestTimeout}
	c.h3 = &http3.Server{
		Handler: http.HandlerFunc(s.serveRequest),
		ConnContext: func(ctx context.Context, _ *quic.Conn) context.Context {
			return context.WithValue(store.WithConnID(ctx, id), connectionKey{}, c)
		},
		MaxHeaderBytes: maxHeaderBytes, ReadHeaderTimeout: readHeaderTimeout,
	}
	c.mu.Lock()
	c.timer = time.AfterFunc(c.idle, c.closeIdle)
	c.mu.Unlock()
	s.mu.Lock()
	s.open[c] = struct{}{}
	ending := s.ending
	s.mu.Unlock()
	defer func() {
		c.timer.Stop()
		s.mu.Lock()
		delete(s.open, c)
		s.mu.Unlock()
		if s.cfg.OnClose != nil {
			s.cfg.OnClose(id)
		}
	}()
	if ending {
		return
	}
	_ = c.h3.ServeQUICConn(conn)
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
		c.ended = time.Now()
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

// closeSoon closes the connection once it has had no request under way for lastAnswer.
func (c *connection) closeSoon() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.idle = lastAnswer
	if c.active == 0 {
		c.timer.Reset(max(0, lastAnswer-time.Since(c.ended)))
	}
}

// retire ends the connection once the requests under way are answered: its client sends the
// others on another one. It is the client that closes it then, when it has the answers. One that
// keeps it open loses it when it is idle, or when no request can be under way any more.
func (c *connection) retire() {
	c.retireOnce.Do(func() {
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), c.retireIn)
			defer cancel()
			_ = c.h3.Shutdown(ctx)
		}()
	})
}

// endConnections retires the connections, and closes those that have no request under way soon.
func (s *Server) endConnections() {
	s.mu.Lock()
	s.ending = true
	open := make([]*connection, 0, len(s.open))
	for c := range s.open {
		open = append(open, c)
	}
	s.mu.Unlock()
	for _, c := range open {
		c.retire()
		c.closeSoon()
	}
}

// serveRequest is the handler of every request: what net/http does for a request over TCP and
// http3 does not.
func (s *Server) serveRequest(w http.ResponseWriter, r *http.Request) {
	c, ok := r.Context().Value(connectionKey{}).(*connection)
	if !ok { // never: every connection that is served has one
		http.Error(w, "the connection is not recorded", http.StatusServiceUnavailable)
		return
	}
	c.begin()
	defer c.end()
	deadline := time.Now().Add(s.cfg.RequestTimeout)
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(deadline)
	_ = rc.SetWriteDeadline(deadline)
	a := &answer{ResponseWriter: w}
	s.handler.ServeHTTP(a, r)
	a.check() // a handler that wrote nothing
	if a.last {
		c.retire()
	}
}

// answer is the answer to a request. A handler ends the connection after it as over TCP, with the
// header "Connection: close", which HTTP/3 has no place for and http3 leaves out.
type answer struct {
	http.ResponseWriter
	last bool // the connection ends
}

func (a *answer) check() {
	a.last = a.last || strings.EqualFold(a.Header().Get("Connection"), "close")
}

func (a *answer) WriteHeader(status int) {
	a.check()
	a.ResponseWriter.WriteHeader(status)
}

func (a *answer) Write(p []byte) (int, error) {
	a.check()
	return a.ResponseWriter.Write(p)
}

// Unwrap is for http.ResponseController.
func (a *answer) Unwrap() http.ResponseWriter { return a.ResponseWriter }
