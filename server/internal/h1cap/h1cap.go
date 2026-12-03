package h1cap

import (
	"bytes"
	"crypto/tls"
	"errors"
	"net"
	"strings"
	"sync"
)

// DefaultMaxHead bounds the request head a Capturer keeps.
const DefaultMaxHead = 32 << 10

// Status says why a capture ended.
type Status string

const (
	StatusPending   Status = ""
	StatusComplete  Status = "complete"  // the head ended with an empty line
	StatusTruncated Status = "truncated" // the head exceeded the size limit
	StatusClosed    Status = "closed"    // the connection ended inside the head
)

// Capturer accumulates the first request head. It is safe for one writer; Bytes and Status may
// be called concurrently.
type Capturer struct {
	mu     sync.Mutex
	max    int
	buf    []byte
	status Status
	// lead counts the CR and LF bytes before the request line; it is final once inLine is set.
	// Keeping it makes each Write scan only the new bytes, however the client splits its writes.
	lead   int
	inLine bool
	// scanned counts the bytes Write examined (tests check that it grows linearly).
	scanned int
}

// NewCapturer returns a Capturer that keeps at most max bytes (DefaultMaxHead when max <= 0).
func NewCapturer(max int) *Capturer {
	if max <= 0 {
		max = DefaultMaxHead
	}
	return &Capturer{max: max}
}

// Write feeds client-to-server bytes. It never fails.
func (c *Capturer) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.status != StatusPending {
		return len(p), nil
	}
	start := max(0, len(c.buf)-3) // the terminator may straddle two writes
	c.buf = append(c.buf, p...)
	lead := c.lead
	for !c.inLine && c.lead < len(c.buf) {
		if b := c.buf[c.lead]; b != '\r' && b != '\n' {
			c.inLine = true
			break
		}
		c.lead++
	}
	from := max(start, c.lead)
	c.scanned += c.lead - lead + len(c.buf) - from
	end := headEnd(c.buf, from)
	switch {
	case end >= 0 && end <= c.max:
		c.buf = c.buf[:end]
		c.status = StatusComplete
	case len(c.buf) > c.max:
		c.buf = c.buf[:c.max]
		c.status = StatusTruncated
	}
	return len(p), nil
}

// headEnd returns the length of the head including its terminating empty line, or -1, searching
// from from. Empty lines before the request line, which RFC 9112 section 2.2 allows, are skipped
// by the caller, which passes a from past them.
func headEnd(b []byte, from int) int {
	for i := from; i < len(b); i++ {
		if b[i] != '\n' {
			continue
		}
		if i+1 < len(b) && b[i+1] == '\n' {
			return i + 2
		}
		if i+2 < len(b) && b[i+1] == '\r' && b[i+2] == '\n' {
			return i + 3
		}
	}
	return -1
}

// Close marks a capture whose connection ended and returns the final status.
func (c *Capturer) Close() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.status == StatusPending {
		c.status = StatusClosed
	}
	return c.status
}

// Status reports why the capture ended, or StatusPending.
func (c *Capturer) Status() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status
}

// Bytes returns a copy of the captured head as received, credentials included. Wrap hands the
// head out only after applying its Policy.
func (c *Capturer) Bytes() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.buf...)
}

// Wrap returns a net.Conn that tees what is read from conn into a new Capturer and calls onDone
// once, from the reading goroutine, when the first request head is complete, truncated or the
// connection ends. onDone receives the head with policy applied (Policy.Redact) and what it
// replaced: of a covered value, only its length leaves this package. ConnectionState is
// forwarded when conn has it.
func Wrap(conn net.Conn, max int, policy Policy, onDone func(raw []byte, status Status, redacted []Redacted)) net.Conn {
	w := &conn1{Conn: conn, c: NewCapturer(max), policy: policy, onDone: onDone}
	if st, ok := conn.(interface{ ConnectionState() tls.ConnectionState }); ok {
		return &tlsConn1{conn1: w, st: st}
	}
	return w
}

type conn1 struct {
	net.Conn
	c      *Capturer
	policy Policy
	once   sync.Once
	onDone func([]byte, Status, []Redacted)
}

func (w *conn1) Read(p []byte) (int, error) {
	n, err := w.Conn.Read(p)
	if n > 0 && w.c.Status() == StatusPending {
		w.c.Write(p[:n])
		if w.c.Status() != StatusPending {
			w.done()
		}
	}
	if err != nil {
		w.done()
	}
	return n, err
}

func (w *conn1) Close() error {
	w.done()
	return w.Conn.Close()
}

func (w *conn1) done() {
	w.once.Do(func() {
		status := w.c.Close()
		if w.onDone != nil {
			raw, redacted := w.policy.Redact(w.c.Bytes())
			w.onDone(raw, status, redacted)
		}
	})
}

// NetConn returns the wrapped connection.
func (w *conn1) NetConn() net.Conn { return w.Conn }

type tlsConn1 struct {
	*conn1
	st interface{ ConnectionState() tls.ConnectionState }
}

// ConnectionState forwards to the wrapped TLS connection.
func (w *tlsConn1) ConnectionState() tls.ConnectionState { return w.st.ConnectionState() }

// Header is one header line: the name exactly as sent (case kept) and the value without the
// surrounding whitespace.
type Header struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// Request is a decoded request head.
type Request struct {
	Method  string   `json:"method"`
	Target  string   `json:"target"`
	Proto   string   `json:"proto"`
	Headers []Header `json:"headers"`
	// LineEnding is "crlf", "lf" or "mixed".
	LineEnding string `json:"lineEnding"`
	// LeadingEmptyLines counts empty lines before the request line.
	LeadingEmptyLines int `json:"leadingEmptyLines"`
	// Complete is false when the capture ended before the empty line.
	Complete bool `json:"complete"`
	// Errors lists lines that do not parse; they are skipped.
	Errors []string `json:"errors"`
}

// ErrNoRequestLine reports a capture without a parseable request line.
var ErrNoRequestLine = errors.New("h1cap: no HTTP request line")

// ParseRequest decodes a captured request head. Obsolete line folding is kept as a separate
// error entry; nothing is normalised.
func ParseRequest(raw []byte) (*Request, error) {
	r := &Request{Headers: []Header{}, Errors: []string{}}
	crlf, lf := 0, 0
	lines := [][]byte{}
	rest := raw
	for len(rest) > 0 {
		i := bytes.IndexByte(rest, '\n')
		if i < 0 {
			lines = append(lines, rest) // incomplete last line
			break
		}
		line := rest[:i]
		if len(line) > 0 && line[len(line)-1] == '\r' {
			line = line[:len(line)-1]
			crlf++
		} else {
			lf++
		}
		lines = append(lines, line)
		rest = rest[i+1:]
	}
	switch {
	case crlf > 0 && lf > 0:
		r.LineEnding = "mixed"
	case lf > 0:
		r.LineEnding = "lf"
	default:
		r.LineEnding = "crlf"
	}
	for len(lines) > 0 && len(lines[0]) == 0 {
		r.LeadingEmptyLines++
		lines = lines[1:]
	}
	if len(lines) == 0 {
		return nil, ErrNoRequestLine
	}
	parts := strings.SplitN(string(lines[0]), " ", 3)
	if len(parts) != 3 || parts[0] == "" || !strings.HasPrefix(parts[2], "HTTP/") {
		return nil, ErrNoRequestLine
	}
	r.Method, r.Target, r.Proto = parts[0], parts[1], parts[2]
	for _, line := range lines[1:] {
		if len(line) == 0 {
			r.Complete = true
			break
		}
		if line[0] == ' ' || line[0] == '\t' {
			r.Errors = append(r.Errors, "obsolete line folding: "+string(line))
			continue
		}
		name, value, ok := bytes.Cut(line, []byte(":"))
		if !ok || len(name) == 0 {
			r.Errors = append(r.Errors, "not a header line: "+string(line))
			continue
		}
		r.Headers = append(r.Headers, Header{Name: string(name), Value: string(bytes.Trim(value, " \t"))})
	}
	return r, nil
}

// HeaderOrder returns the header names in wire order with their original case.
func (r *Request) HeaderOrder() []string {
	names := make([]string, len(r.Headers))
	for i, h := range r.Headers {
		names[i] = h.Name
	}
	return names
}
