package h1cap_test

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
)

const curlHead = "GET /fp?x=1 HTTP/1.1\r\nHost: lab.example\r\nUser-Agent: curl/8.11.0\r\nAccept: */*\r\nX-Mixed-CASE: a b \r\n\r\n"

func feed(in string, chunk int) *h1cap.Capturer {
	c := h1cap.NewCapturer(0)
	for len(in) > 0 {
		n := min(chunk, len(in))
		c.Write([]byte(in[:n]))
		in = in[n:]
	}
	return c
}

func TestCaptureAndParse(t *testing.T) {
	for _, chunk := range []int{1, 2, 3, 7, len(curlHead)} {
		c := feed(curlHead+"body bytes that must not be kept", chunk)
		if c.Status() != h1cap.StatusComplete || string(c.Bytes()) != curlHead {
			t.Fatalf("chunk %d: status %q, capture %q", chunk, c.Status(), c.Bytes())
		}
	}
	r, err := h1cap.ParseRequest([]byte(curlHead))
	if err != nil {
		t.Fatal(err)
	}
	if r.Method != "GET" || r.Target != "/fp?x=1" || r.Proto != "HTTP/1.1" || !r.Complete || r.LineEnding != "crlf" {
		t.Errorf("request = %+v", r)
	}
	if got := strings.Join(r.HeaderOrder(), ","); got != "Host,User-Agent,Accept,X-Mixed-CASE" {
		t.Errorf("header order = %s", got)
	}
	if r.Headers[3].Value != "a b" {
		t.Errorf("value = %q", r.Headers[3].Value)
	}
}

func TestCaptureVariants(t *testing.T) {
	lf := feed("\r\nGET / HTTP/1.0\nHost: x\n\nrest", 4)
	if lf.Status() != h1cap.StatusComplete || string(lf.Bytes()) != "\r\nGET / HTTP/1.0\nHost: x\n\n" {
		t.Fatalf("bare LF: %q %q", lf.Status(), lf.Bytes())
	}
	r, err := h1cap.ParseRequest(lf.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if r.LineEnding != "mixed" || r.LeadingEmptyLines != 1 || r.Proto != "HTTP/1.0" || !r.Complete {
		t.Errorf("request = %+v", r)
	}

	big := h1cap.NewCapturer(64)
	big.Write([]byte("GET / HTTP/1.1\r\nCookie: " + strings.Repeat("a", 100) + "\r\n\r\n"))
	if big.Status() != h1cap.StatusTruncated || len(big.Bytes()) != 64 {
		t.Errorf("truncated: %q, %d bytes", big.Status(), len(big.Bytes()))
	}
	if r, err := h1cap.ParseRequest(big.Bytes()); err != nil || r.Complete {
		t.Errorf("truncated head parses as complete: %+v %v", r, err)
	}

	open := h1cap.NewCapturer(0)
	open.Write([]byte("GET / HTTP/1.1\r\nHost: x\r\n"))
	if open.Close() != h1cap.StatusClosed {
		t.Errorf("closed status = %q", open.Status())
	}

	for _, bad := range []string{"", "\r\n", "HELLO\r\n\r\n", "GET /\r\n\r\n", "\x16\x03\x01\x02\x00"} {
		if _, err := h1cap.ParseRequest([]byte(bad)); err == nil {
			t.Errorf("ParseRequest(%q) succeeded", bad)
		}
	}
	r, _ = h1cap.ParseRequest([]byte("GET / HTTP/1.1\r\nBad line\r\n folded\r\nOK: 1\r\n\r\n"))
	if len(r.Headers) != 1 || len(r.Errors) != 2 {
		t.Errorf("headers %+v errors %v", r.Headers, r.Errors)
	}
}

type oneConnListener struct {
	conn net.Conn
	once sync.Once
	done chan struct{}
}

func (l *oneConnListener) Accept() (net.Conn, error) {
	var c net.Conn
	l.once.Do(func() { c = l.conn })
	if c != nil {
		return c, nil
	}
	<-l.done
	return nil, net.ErrClosed
}

func (l *oneConnListener) Close() error {
	select {
	case <-l.done:
	default:
		close(l.done)
	}
	return nil
}

func (l *oneConnListener) Addr() net.Addr { return &net.TCPAddr{} }

// TestWrapServesRealClient serves net/http on a wrapped connection with a real Go client.
func TestWrapServesRealClient(t *testing.T) {
	serverSide, clientSide := net.Pipe()
	got := make(chan []byte, 1)
	wrapped := h1cap.Wrap(serverSide, 0, h1cap.DefaultPolicy, func(raw []byte, s h1cap.Status, _ []h1cap.Redacted) {
		if s == h1cap.StatusComplete {
			got <- raw
		}
		close(got)
	})
	l := &oneConnListener{conn: wrapped, done: make(chan struct{})}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "ok")
	})}
	go srv.Serve(l)
	defer srv.Close()

	client := &http.Client{Transport: &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) { return clientSide, nil },
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://lab.example/hello", nil)
	req.Header.Set("X-Probe", "1")
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "ok" {
		t.Errorf("body = %q", body)
	}
	raw, ok := <-got
	if !ok {
		t.Fatal("capture did not complete")
	}
	if !bytes.HasPrefix(raw, []byte("GET /hello HTTP/1.1\r\nHost: lab.example\r\n")) || !bytes.HasSuffix(raw, []byte("\r\n\r\n")) {
		t.Errorf("capture = %q", raw)
	}
	if r, err := h1cap.ParseRequest(raw); err != nil || !strings.Contains(strings.Join(r.HeaderOrder(), ","), "X-Probe") {
		t.Errorf("parsed = %+v, %v", r, err)
	}
}

func FuzzCapturer(f *testing.F) {
	f.Add([]byte(curlHead), uint8(1))
	f.Add([]byte("\n\nGET / HTTP/1.1\n\n"), uint8(3))
	f.Fuzz(func(t *testing.T, in []byte, chunk uint8) {
		step := int(chunk%16) + 1
		a, b := h1cap.NewCapturer(512), h1cap.NewCapturer(512)
		a.Write(in)
		for rest := in; len(rest) > 0; {
			n := min(step, len(rest))
			b.Write(rest[:n])
			rest = rest[n:]
		}
		if a.Status() != b.Status() || !bytes.Equal(a.Bytes(), b.Bytes()) {
			t.Fatalf("chunking changed the capture: %q/%q %q/%q", a.Status(), b.Status(), a.Bytes(), b.Bytes())
		}
		if !bytes.HasPrefix(in, a.Bytes()) || len(a.Bytes()) > 512 {
			t.Fatalf("capture is not a bounded prefix")
		}
	})
}

func FuzzParseRequest(f *testing.F) {
	f.Add([]byte(curlHead))
	f.Add([]byte("GET / HTTP/1.1\nA:b\n c\n\n"))
	f.Fuzz(func(t *testing.T, raw []byte) {
		r, err := h1cap.ParseRequest(raw)
		if err != nil {
			return
		}
		if r.Method == "" || !strings.HasPrefix(r.Proto, "HTTP/") {
			t.Fatalf("accepted request without method or protocol: %+v", r)
		}
		for _, h := range r.Headers {
			if h.Name == "" || strings.ContainsAny(h.Name, "\n") {
				t.Fatalf("bad header name %q", h.Name)
			}
		}
	})
}
