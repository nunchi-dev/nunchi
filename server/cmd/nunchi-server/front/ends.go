package front

import (
	"net/http"
	"strings"
	"sync"
	"time"
)

// lastAnswer is how long an HTTP/2 connection that is to end has no request under way before it is
// closed: for its client to read the last answer. It is shorter than the pauses of a page that
// polls.
const lastAnswer = 250 * time.Millisecond

// h2Conn serves the requests of one HTTP/2 connection, and ends it after an answer that says so
// with the header "Connection: close", which HTTP/2 itself has no place for.
//
// x/net/http2 does so as well, with a GOAWAY that it sends ahead of the answer. But there are
// browsers that then drop every answer which they have not read to its end: those of GNOME's
// WebKit, whose libsoup does so up to 3.6 at least. A visitor's deletion would look failed there.
// So the connection is closed once the answers are read, and tells no client that it will be: one
// that sends a request just then sends it again, as on any connection that was idle.
type h2Conn struct {
	next  http.Handler
	close func() error

	mu     sync.Mutex
	active int  // requests under way
	ends   bool // once they are answered
	timer  *time.Timer
}

func (c *h2Conn) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	c.begin()
	defer c.end()
	a := &h2Answer{ResponseWriter: w, conn: c}
	c.next.ServeHTTP(a, r)
	a.check() // a handler that wrote nothing
}

func (c *h2Conn) begin() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.active++
	if c.timer != nil {
		c.timer.Stop()
	}
}

func (c *h2Conn) end() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.active--; c.active == 0 && c.ends {
		c.timer = time.AfterFunc(lastAnswer, c.closeIdle)
	}
}

func (c *h2Conn) closeIdle() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.active == 0 {
		_ = c.close()
	}
}

func (c *h2Conn) retire() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ends = true
}

// h2Answer is the answer to a request over HTTP/2.
type h2Answer struct {
	http.ResponseWriter
	conn *h2Conn
}

func (a *h2Answer) check() {
	if h := a.Header(); strings.EqualFold(h.Get("Connection"), "close") {
		h.Del("Connection")
		a.conn.retire()
	}
}

func (a *h2Answer) WriteHeader(status int) {
	a.check()
	a.ResponseWriter.WriteHeader(status)
}

func (a *h2Answer) Write(p []byte) (int, error) {
	a.check()
	return a.ResponseWriter.Write(p)
}

// Unwrap is for http.ResponseController.
func (a *h2Answer) Unwrap() http.ResponseWriter { return a.ResponseWriter }
