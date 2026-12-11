package front_test

import (
	"bytes"
	"crypto/tls"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/hpack"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
)

// An answer that ends its HTTP/2 connection is read before anything tells of the end: there are
// browsers that drop it when a GOAWAY comes first (h2Conn). The connection is closed once the
// requests on it are answered, for a moment.
func TestAnswerThatEndsAnHTTP2Connection(t *testing.T) {
	body := strings.Repeat("x", 100<<10)
	leave := make(chan struct{})
	e := start(t, func(c *front.Config) {
		c.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/last":
				w.Header().Set("Connection", "close")
				w.Header().Set("Content-Type", "text/plain")
				io.WriteString(w, body)
			case "/last-empty":
				w.Header().Set("Connection", "close")
			case "/slow":
				<-leave
			}
		})
	})
	c, err := tls.Dial("tcp", e.addr, &tls.Config{InsecureSkipVerify: true, NextProtos: []string{"h2"}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(20 * time.Second))
	if _, err := io.WriteString(c, http2.ClientPreface); err != nil {
		t.Fatal(err)
	}
	fr := http2.NewFramer(c, c)
	if err := fr.WriteSettings(http2.Setting{ID: http2.SettingInitialWindowSize, Val: 1 << 20}); err != nil {
		t.Fatal(err)
	}
	if err := fr.WriteWindowUpdate(0, 1<<20); err != nil {
		t.Fatal(err)
	}
	ask := func(stream uint32, path string) {
		t.Helper()
		var block bytes.Buffer
		enc := hpack.NewEncoder(&block)
		for _, f := range [][2]string{{":method", "GET"}, {":scheme", "https"}, {":authority", "lab.example"}, {":path", path}} {
			if err := enc.WriteField(hpack.HeaderField{Name: f[0], Value: f[1]}); err != nil {
				t.Fatal(err)
			}
		}
		if err := fr.WriteHeaders(http2.HeadersFrameParam{StreamID: stream, BlockFragment: block.Bytes(), EndStream: true, EndHeaders: true}); err != nil {
			t.Fatal(err)
		}
	}
	// answer reads to the end of the answer of a stream, and returns how many bytes it has.
	answer := func(stream uint32) (n int) {
		t.Helper()
		for {
			f, err := fr.ReadFrame()
			if err != nil {
				t.Fatalf("stream %d, after %d bytes: %v", stream, n, err)
			}
			switch f := f.(type) {
			case *http2.GoAwayFrame, *http2.RSTStreamFrame:
				t.Fatalf("stream %d, after %d bytes: %v", stream, n, f)
			case *http2.DataFrame:
				n += len(f.Data())
			}
			if f.Header().StreamID == stream && f.Header().Flags.Has(http2.FlagDataEndStream) {
				return n
			}
		}
	}
	ask(1, "/slow")
	ask(3, "/last")
	if n := answer(3); n != len(body) {
		t.Errorf("%d bytes of %d came", n, len(body))
	}
	// It goes on while a request is under way, and takes others.
	time.Sleep(time.Second)
	ask(5, "/last-empty")
	answer(5)
	close(leave)
	answer(1)
	start := time.Now()
	for {
		if _, err := fr.ReadFrame(); err != nil {
			break // the end
		}
	}
	if took := time.Since(start); took < 100*time.Millisecond || took > 10*time.Second {
		t.Errorf("the connection ended after %v", took)
	}
}
