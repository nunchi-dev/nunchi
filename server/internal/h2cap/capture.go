package h2cap

import (
	"crypto/tls"
	"errors"
	"net"
	"sync"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
)

// ClientPreface is the fixed start of every HTTP/2 client connection (RFC 9113, section 3.4).
const ClientPreface = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"

// DefaultMaxCapture bounds the bytes a Capturer keeps.
const DefaultMaxCapture = 64 << 10

// Frame types and flags used by the capture rules.
const (
	FrameData         = 0x0
	FrameHeaders      = 0x1
	FramePriority     = 0x2
	FrameRSTStream    = 0x3
	FrameSettings     = 0x4
	FramePushPromise  = 0x5
	FramePing         = 0x6
	FrameGoAway       = 0x7
	FrameWindowUpdate = 0x8
	FrameContinuation = 0x9

	FlagEndStream  = 0x1
	FlagAck        = 0x1
	FlagEndHeaders = 0x4
	FlagPadded     = 0x8
	FlagPriority   = 0x20

	frameHeaderLen = 9
	maxFrames      = 256
)

// ErrNoPreface reports a stream that does not start with the HTTP/2 client preface.
var ErrNoPreface = errors.New("h2cap: stream does not start with the HTTP/2 client preface")

// Status says why a capture ended.
type Status string

const (
	// StatusPending: the capture is still collecting frames.
	StatusPending Status = ""
	// StatusComplete: the first request ended (END_STREAM) or its body started (DATA).
	StatusComplete Status = "complete"
	// StatusTruncated: the size or frame budget ran out first.
	StatusTruncated Status = "truncated"
	// StatusNoPreface: the stream is not HTTP/2.
	StatusNoPreface Status = "no-preface"
	// StatusClosed: the connection ended before the first request finished.
	StatusClosed Status = "closed"
)

// Capturer accumulates the client preface and whole frames until the first request is complete.
// It is safe for use by one writer; Bytes and Status may be called concurrently.
type Capturer struct {
	mu      sync.Mutex
	max     int
	buf     []byte // captured bytes: preface and whole frames
	pending []byte // bytes of the unit being assembled
	preface bool
	frames  int
	status  Status
	// endStream is set once a HEADERS frame ended its stream; inBlock while a header block
	// continues in CONTINUATION frames.
	endStream, inBlock bool
}

// NewCapturer returns a Capturer that keeps at most max bytes (DefaultMaxCapture when max <= 0).
func NewCapturer(max int) *Capturer {
	if max <= 0 {
		max = DefaultMaxCapture
	}
	return &Capturer{max: max}
}

// Write feeds client-to-server bytes. It never fails, so it can sit behind an io.TeeReader.
func (c *Capturer) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.status != StatusPending {
		return len(p), nil
	}
	c.pending = append(c.pending, p...)
	c.advance()
	return len(p), nil
}

// advance consumes complete units from pending; the caller holds mu.
func (c *Capturer) advance() {
	for c.status == StatusPending {
		if !c.preface {
			n := min(len(c.pending), len(ClientPreface))
			if string(c.pending[:n]) != ClientPreface[:n] {
				c.finish(StatusNoPreface)
				return
			}
			if n < len(ClientPreface) {
				return
			}
			c.buf = append(c.buf, c.pending[:n]...)
			c.pending = c.pending[n:]
			c.preface = true
			continue
		}
		if len(c.pending) < frameHeaderLen {
			return
		}
		length := int(c.pending[0])<<16 | int(c.pending[1])<<8 | int(c.pending[2])
		typ, flags := c.pending[3], c.pending[4]
		if typ == FrameData {
			c.finish(StatusComplete) // the request body starts: keep it out of the capture
			return
		}
		if len(c.buf)+frameHeaderLen+length > c.max || c.frames >= maxFrames {
			c.finish(StatusTruncated)
			return
		}
		if len(c.pending) < frameHeaderLen+length {
			return
		}
		c.buf = append(c.buf, c.pending[:frameHeaderLen+length]...)
		c.pending = c.pending[frameHeaderLen+length:]
		c.frames++
		switch {
		case typ == FrameHeaders:
			c.endStream = c.endStream || flags&FlagEndStream != 0
			c.inBlock = flags&FlagEndHeaders == 0
		case typ == FrameContinuation && c.inBlock:
			c.inBlock = flags&FlagEndHeaders == 0
		}
		if c.endStream && !c.inBlock {
			c.finish(StatusComplete) // the first request has no body and its header block is whole
		}
	}
}

func (c *Capturer) finish(s Status) {
	c.status = s
	c.pending = nil
}

// Close marks a capture whose connection ended. It returns the final status.
func (c *Capturer) Close() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.status == StatusPending {
		c.finish(StatusClosed)
	}
	return c.status
}

// Status reports why the capture ended, or StatusPending.
func (c *Capturer) Status() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status
}

// Bytes returns a copy of the captured bytes: the preface followed by whole frames, as received,
// credentials included. Wrap hands the capture out only after Redact.
func (c *Capturer) Bytes() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.buf...)
}

// Wrap returns a net.Conn that tees what is read from conn into a new Capturer until it is done,
// and calls onDone once, from the reading goroutine, when the capture ends (complete, truncated or
// because the connection was closed). onDone receives the capture with policy applied (Redact),
// the h1cap.Report of what it replaced, and how many bytes of undecodable header blocks it
// dropped. Of a covered value, only its length leaves this package, with, for a Huffman-coded
// literal, the literal's length in bytes, which the frames keep as sent. If conn exposes
// ConnectionState (a *tls.Conn), the wrapper does too, so golang.org/x/net/http2 still sees a TLS
// connection.
func Wrap(conn net.Conn, max int, policy h1cap.Policy, onDone func(raw []byte, status Status, report h1cap.Report, dropped int)) net.Conn {
	w := &conn2{Conn: conn, c: NewCapturer(max), policy: policy, onDone: onDone}
	if st, ok := conn.(interface{ ConnectionState() tls.ConnectionState }); ok {
		return &tlsConn2{conn2: w, st: st}
	}
	return w
}

type conn2 struct {
	net.Conn
	c      *Capturer
	policy h1cap.Policy
	once   sync.Once
	onDone func([]byte, Status, h1cap.Report, int)
}

func (w *conn2) Read(p []byte) (int, error) {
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

func (w *conn2) Close() error {
	w.done()
	return w.Conn.Close()
}

func (w *conn2) done() {
	w.once.Do(func() {
		status := w.c.Close()
		if w.onDone != nil {
			raw, report, dropped := Redact(w.c.Bytes(), w.policy)
			w.onDone(raw, status, report, dropped)
		}
	})
}

// NetConn returns the wrapped connection.
func (w *conn2) NetConn() net.Conn { return w.Conn }

type tlsConn2 struct {
	*conn2
	st interface{ ConnectionState() tls.ConnectionState }
}

// ConnectionState forwards to the wrapped TLS connection.
func (w *tlsConn2) ConnectionState() tls.ConnectionState { return w.st.ConnectionState() }
