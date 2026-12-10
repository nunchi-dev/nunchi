package h2cap_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/http2"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap/h2test"
)

func capture(t *testing.T, in []byte, chunk int) *h2cap.Capturer {
	t.Helper()
	c := h2cap.NewCapturer(0)
	for len(in) > 0 {
		n := min(chunk, len(in))
		c.Write(in[:n])
		in = in[n:]
	}
	return c
}

func TestCaptureChromeByteByByte(t *testing.T) {
	in := h2test.Chrome()
	whole := capture(t, in, len(in))
	split := capture(t, in, 1)
	if whole.Status() != h2cap.StatusComplete || split.Status() != h2cap.StatusComplete {
		t.Fatalf("status = %q / %q", whole.Status(), split.Status())
	}
	if !bytes.Equal(whole.Bytes(), in) || !bytes.Equal(split.Bytes(), in) {
		t.Fatalf("capture differs from the input")
	}

	p, err := h2cap.ParsePreface(whole.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	types := make([]uint8, len(p.Frames))
	for i, f := range p.Frames {
		types[i] = f.Type
	}
	if !slices.Equal(types, []uint8{h2cap.FrameSettings, h2cap.FrameWindowUpdate, h2cap.FrameHeaders}) {
		t.Errorf("frame types = %v", types)
	}
	want := []h2cap.Setting{{1, 65536}, {2, 0}, {4, 6291456}, {6, 262144}}
	if s := p.FirstSettings(); s == nil || !slices.Equal(s.Settings, want) {
		t.Errorf("settings = %+v", p.Settings)
	}
	if len(p.WindowUpdates) != 1 || p.WindowUpdates[0] != (h2cap.WindowUpdate{StreamID: 0, Increment: 15663105}) {
		t.Errorf("window updates = %+v", p.WindowUpdates)
	}
	h := p.Headers
	if h == nil || !h.Complete || !h.EndStream || h.StreamID != 1 {
		t.Fatalf("headers = %+v", h)
	}
	if h.Priority == nil || *h.Priority != (h2cap.Priority{StreamID: 1, Exclusive: true, DependsOn: 0, Weight: 255}) {
		t.Errorf("headers priority = %+v", h.Priority)
	}
	if got := strings.Join(h.PseudoHeaderOrder, ","); got != ":method,:authority,:scheme,:path" {
		t.Errorf("pseudo-header order = %s", got)
	}
	if len(h.Fields) != len(h2test.ChromeRequestHeaders) || h.Fields[8].Name != "user-agent" {
		t.Errorf("fields = %+v", h.Fields)
	}
	if len(h.Representations) != len(h.Fields) {
		t.Errorf("%d representations for %d fields", len(h.Representations), len(h.Fields))
	}
	if h.Representations[0].Kind != "indexed" || h.Representations[0].Index != 2 { // :method GET
		t.Errorf("first representation = %+v", h.Representations[0])
	}
	if len(p.Errors) != 0 || p.TrailingBytes != 0 {
		t.Errorf("errors %v, trailing %d", p.Errors, p.TrailingBytes)
	}
}

func TestCaptureFirefoxPriorityTreeAndContinuation(t *testing.T) {
	in := h2test.FirefoxLegacy()
	c := capture(t, in, 7)
	if c.Status() != h2cap.StatusComplete {
		t.Fatalf("status = %q", c.Status())
	}
	p, err := h2cap.ParsePreface(c.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Priorities) != 6 || p.Priorities[3] != (h2cap.Priority{StreamID: 9, DependsOn: 7, Weight: 0}) {
		t.Errorf("priorities = %+v", p.Priorities)
	}
	if p.Headers == nil || !p.Headers.Complete || p.Headers.StreamID != 15 {
		t.Fatalf("headers = %+v", p.Headers)
	}
	if got := strings.Join(p.Headers.PseudoHeaderOrder, ","); got != ":method,:path,:authority,:scheme" {
		t.Errorf("pseudo-header order = %s", got)
	}
	if n := len(p.Frames); n < 10 || p.Frames[n-1].Type != h2cap.FrameContinuation {
		t.Errorf("expected CONTINUATION frames, got %+v", p.Frames)
	}
}

func TestCaptureStopsBeforeRequestBody(t *testing.T) {
	head := h2test.Preface(
		h2test.Settings(2, 0),
		h2test.Headers(1, false, nil, 0, h2test.Header{Name: ":method", Value: "POST"}, h2test.Header{Name: ":path", Value: "/collect"},
			h2test.Header{Name: ":scheme", Value: "https"}, h2test.Header{Name: ":authority", Value: "lab.example"}),
		h2test.WindowUpdate(1, 1000),
	)
	body := h2test.Preface(h2test.Data(1, true, []byte(`{"sid":"secret payload"}`)))[len(http2.ClientPreface):]
	c := capture(t, append(append([]byte(nil), head...), body...), 5)
	if c.Status() != h2cap.StatusComplete {
		t.Fatalf("status = %q", c.Status())
	}
	if !bytes.Equal(c.Bytes(), head) {
		t.Errorf("capture includes the request body or misses frames: %d bytes, want %d", len(c.Bytes()), len(head))
	}
}

func TestCaptureLimitsAndErrors(t *testing.T) {
	if c := capture(t, []byte("GET / HTTP/1.1\r\n\r\n"), 3); c.Status() != h2cap.StatusNoPreface || len(c.Bytes()) != 0 {
		t.Errorf("plain HTTP: status %q, %d bytes", c.Status(), len(c.Bytes()))
	}
	small := h2cap.NewCapturer(64)
	small.Write(h2test.Chrome())
	if small.Status() != h2cap.StatusTruncated || len(small.Bytes()) > 64 {
		t.Errorf("small budget: status %q, %d bytes", small.Status(), len(small.Bytes()))
	}
	partial := h2cap.NewCapturer(0)
	partial.Write(h2test.Chrome()[:40])
	if partial.Close() != h2cap.StatusClosed {
		t.Errorf("closed capture status %q", partial.Status())
	}
	if _, err := h2cap.ParsePreface([]byte("PRI * HTTP/1.1")); err == nil {
		t.Errorf("ParsePreface accepted a bad preface")
	}
}

// TestWrapServesRealClient runs golang.org/x/net/http2 on a wrapped connection with a real Go
// client and checks that the capture holds the client's preface and first request.
// HPACK lets one byte stand for a field of the dynamic table: a 64 KiB capture can name a 4 KB
// field tens of thousands of times. The decoded view keeps the fields up to MaxHeaderFields and
// MaxHeaderListSize and counts the rest, so it stays small whatever the capture holds.
func TestDecodedHeaderFieldsAreBounded(t *testing.T) {
	fields := []h2test.Header{{Name: ":method", Value: "GET"}, {Name: ":path", Value: "/"}}
	for range 60000 { // the first one enters the dynamic table; the others are one byte each
		fields = append(fields, h2test.Header{Name: "x-amplified", Value: strings.Repeat("v", 4000)})
	}
	raw := h2test.Preface(h2test.Settings(), h2test.Headers(1, true, nil, 16384, fields...))
	if len(raw) > h2cap.DefaultMaxCapture {
		t.Fatalf("the capture has %d bytes", len(raw))
	}
	p, err := h2cap.ParsePreface(raw)
	if err != nil || len(p.Errors) != 0 {
		t.Fatal(err, p.Errors)
	}
	h := p.Headers
	size := 0
	for _, f := range h.Fields {
		size += len(f.Name) + len(f.Value) + 32
	}
	if size > h2cap.MaxHeaderListSize || len(h.Fields) > h2cap.MaxHeaderFields || len(h.Fields)+h.FieldsOmitted != len(fields) {
		t.Errorf("%d fields of %d bytes, %d omitted", len(h.Fields), size, h.FieldsOmitted)
	}
	if !slices.Equal(h.PseudoHeaderOrder, []string{":method", ":path"}) {
		t.Errorf("pseudo-header order %v", h.PseudoHeaderOrder)
	}
	if len(h.Representations) != h2cap.MaxHeaderFields || len(h.Representations)+h.RepresentationsOmitted != len(fields) {
		t.Errorf("%d representations, %d omitted", len(h.Representations), h.RepresentationsOmitted)
	}
	if view, _ := json.Marshal(p); len(view) > 64<<10 {
		t.Errorf("the decoded view takes %d bytes", len(view))
	}
}

// The last cookies are left out before any other field, and what is kept stays in wire order
// (contracts-bundle-r5-1).
func TestCookiesAreLeftOutFirst(t *testing.T) {
	field := func(name, value string) h2test.Header { return h2test.Header{Name: name, Value: value} }
	decode := func(fields ...h2test.Header) *h2cap.HeaderBlock {
		t.Helper()
		p, err := h2cap.ParsePreface(h2test.Preface(h2test.Settings(), h2test.Headers(1, true, nil, 16384, fields...)))
		if err != nil || len(p.Errors) != 0 {
			t.Fatal(err, p.Errors)
		}
		return p.Headers
	}
	for _, size := range []int{10, 95, 400} { // past the number of fields, or past their size
		fields := []h2test.Header{field(":method", "GET"), field("accept", "*/*")}
		for i := range 300 {
			if i == 100 {
				fields = append(fields, field("sec-gpc", "1"))
			}
			fields = append(fields, field("cookie", fmt.Sprintf("c%03d=%s", i, strings.Repeat("x", size))))
		}
		fields = append(fields, field("priority", "u=0, i"))
		h := decode(fields...)
		var others []string
		last, total := -1, 0
		for _, f := range h.Fields {
			total += len(f.Name) + len(f.Value) + 32
			if f.Name != "cookie" {
				others = append(others, f.Name)
				continue
			}
			var i int
			if _, err := fmt.Sscanf(f.Value, "c%03d=", &i); err != nil || i != last+1 {
				t.Fatalf("cookie %q after number %d", f.Value[:4], last)
			}
			last = i
		}
		if got := strings.Join(others, " "); got != ":method accept sec-gpc priority" && size != 400 {
			t.Errorf("cookies of %d bytes: the other fields are %s", size, got)
		}
		if !slices.Contains(others, "priority") || len(h.Fields)+h.FieldsOmitted != len(fields) || len(h.Fields) > h2cap.MaxHeaderFields || total > h2cap.MaxHeaderListSize {
			t.Errorf("cookies of %d bytes: %d fields of %d bytes, %d omitted", size, len(h.Fields), total, h.FieldsOmitted)
		}
		if room := h2cap.MaxHeaderListSize - total; len(h.Fields) < h2cap.MaxHeaderFields && room > size+50 {
			t.Errorf("cookies of %d bytes: room for another is left, %d bytes", size, room)
		}
	}
	// Without cookies, the list is cut from its end.
	var fields []h2test.Header
	for i := range 300 {
		fields = append(fields, field(fmt.Sprintf("x-%03d", i), "v"))
	}
	h := decode(fields...)
	if n := len(h.Fields); n != h2cap.MaxHeaderFields || h.Fields[n-1].Name != "x-255" || h.FieldsOmitted != 300-n {
		t.Errorf("%d fields, %d omitted", n, h.FieldsOmitted)
	}
}

// A request path longer than MaxHeaderListSize takes itself and every field after it out of the
// decoded fields, but not out of the pseudo-header order, which fingerprints read
// (server-tls-http-r4-1). A block that names pseudo-headers without end keeps a bounded order.
func TestLongPathKeepsThePseudoHeaderOrder(t *testing.T) {
	long := h2test.Header{Name: ":path", Value: "/" + strings.Repeat("p", 17000)}
	get := h2test.Header{Name: ":method", Value: "GET"}
	host := h2test.Header{Name: ":authority", Value: "lab.example"}
	https := h2test.Header{Name: ":scheme", Value: "https"}
	agent := h2test.Header{Name: "user-agent", Value: "lab"}
	for want, fields := range map[string][]h2test.Header{
		":method,:authority,:scheme,:path": {get, host, https, long, agent}, // Chrome
		":method,:path,:authority,:scheme": {get, long, host, https, agent}, // Firefox
	} {
		p, err := h2cap.ParsePreface(h2test.Preface(h2test.Settings(), h2test.Headers(1, true, nil, 16384, fields...)))
		if err != nil || len(p.Errors) != 0 {
			t.Fatal(err, p.Errors)
		}
		if got := strings.Join(p.Headers.PseudoHeaderOrder, ","); got != want {
			t.Errorf("pseudo-header order %s, want %s", got, want)
		}
		if kept := len(p.Headers.Fields); kept+p.Headers.FieldsOmitted != len(fields) || p.Headers.FieldsOmitted == 0 {
			t.Errorf("%d fields kept, %d omitted of %d", kept, p.Headers.FieldsOmitted, len(fields))
		}
	}

	crafted := []h2test.Header{{Name: ":" + strings.Repeat("n", 3000), Value: "v"}}
	for range 60000 {
		crafted = append(crafted, crafted[0])
	}
	p, err := h2cap.ParsePreface(h2test.Preface(h2test.Settings(), h2test.Headers(1, true, nil, 16384, crafted...)))
	if err != nil {
		t.Fatal(err)
	}
	total := 0
	for _, name := range p.Headers.PseudoHeaderOrder {
		total += len(name)
	}
	if n := len(p.Headers.PseudoHeaderOrder); n == 0 || n > 32 || total > 32*64 {
		t.Errorf("%d pseudo-headers of %d bytes are kept", n, total)
	}
}

func TestWrapServesRealClient(t *testing.T) {
	serverSide, clientSide := net.Pipe()
	var (
		mu     sync.Mutex
		raw    []byte
		status h2cap.Status
		done   = make(chan struct{})
	)
	wrapped := h2cap.Wrap(serverSide, 0, h1cap.DefaultPolicy, func(b []byte, s h2cap.Status, _ h1cap.Report, _ int) {
		mu.Lock()
		raw, status = b, s
		mu.Unlock()
		close(done)
	})
	srv := &http2.Server{}
	go srv.ServeConn(wrapped, &http2.ServeConnOpts{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		io.WriteString(w, "ok "+r.URL.Path)
	})})

	tr := &http2.Transport{AllowHTTP: true}
	cc, err := tr.NewClientConn(clientSide)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://lab.example/fp", nil)
	resp, err := cc.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "ok /fp" {
		t.Errorf("response = %q", body)
	}
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("capture did not finish")
	}
	cc.Close()
	mu.Lock()
	defer mu.Unlock()
	if status != h2cap.StatusComplete {
		t.Fatalf("status = %q", status)
	}
	p, err := h2cap.ParsePreface(raw)
	if err != nil {
		t.Fatal(err)
	}
	if p.Headers == nil || p.Headers.Fields[0].Name == "" {
		t.Fatalf("no request headers captured: %+v", p)
	}
	var path string
	for _, f := range p.Headers.Fields {
		if f.Name == ":path" {
			path = f.Value
		}
	}
	if path != "/fp" {
		t.Errorf(":path = %q", path)
	}
}
