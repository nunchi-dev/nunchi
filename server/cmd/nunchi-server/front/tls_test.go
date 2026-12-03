package front_test

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
)

// reframe rewrites a TLS client's first record: a warning alert goes first, and the handshake
// record claims version 0x0000. crypto/tls servers accept both.
type reframe struct {
	net.Conn
	once sync.Once
}

func (c *reframe) Write(p []byte) (int, error) {
	var out []byte
	c.once.Do(func() {
		if len(p) > 5 && p[0] == 0x16 {
			out = append([]byte{0x15, 0x03, 0x01, 0x00, 0x02, 0x01, 0x5a}, p...)
			out[7+1], out[7+2] = 0, 0
		}
	})
	if out == nil {
		return c.Conn.Write(p)
	}
	if _, err := c.Conn.Write(out); err != nil {
		return 0, err
	}
	return len(p), nil
}

// whoami runs GET /whoami over an HTTP/1.1 TLS connection made from raw and returns the
// connection id the server gave it.
func whoami(t *testing.T, raw net.Conn) string {
	t.Helper()
	tc := tls.Client(raw, &tls.Config{InsecureSkipVerify: true, ServerName: "lab.example", NextProtos: []string{"http/1.1"}})
	if err := tc.HandshakeContext(context.Background()); err != nil {
		t.Fatalf("handshake: %v", err)
	}
	defer tc.Close()
	io.WriteString(tc, "GET /whoami HTTP/1.1\r\nHost: lab.example\r\nConnection: close\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(tc), nil)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	_, id, ok := strings.Cut(string(body), " ")
	id, _, _ = strings.Cut(id, " ")
	if !ok || !strings.HasPrefix(id, "c_") {
		t.Fatalf("whoami = %s", body)
	}
	return id
}

func captureOf(t *testing.T, e *env, id, kind string) store.Capture {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		rec, ok, err := e.st.ConnRecord(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		for _, c := range rec.Captures {
			if ok && c.Kind == kind {
				return c
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("connection %s has no %s capture", id, kind)
	return store.Capture{}
}

// A ClientHello framing crypto/tls accepts is captured and parsed, so a client cannot be served
// over TLS while hiding its ClientHello (review finding server-tls-http-3).
func TestReframedClientHelloIsCaptured(t *testing.T) {
	e := start(t)
	raw, err := net.Dial("tcp", e.addr)
	if err != nil {
		t.Fatal(err)
	}
	id := whoami(t, &reframe{Conn: raw})
	c := captureOf(t, e, id, store.CaptureTLSClientHello)
	var meta struct {
		Records []tlscap.Record `json:"records"`
	}
	if err := json.Unmarshal(c.Meta, &meta); err != nil || len(meta.Records) != 2 || meta.Records[0].ContentType != 21 || meta.Records[1].Version != 0 {
		t.Fatalf("record layout = %s", c.Meta)
	}
	content, err := e.st.Blobs().Get(context.Background(), c.SHA256)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tlscap.ParseClientHello(content); err != nil {
		t.Errorf("the captured ClientHello does not parse: %v", err)
	}
}

// When the parser gives up but crypto/tls serves the client (here: a limit below the size of the
// hello), the bytes read are kept as a tls-records capture next to the error.
func TestUnreadableClientHelloKeepsItsBytes(t *testing.T) {
	e := start(t, func(c *front.Config) { c.MaxClientHello = 64 })
	raw, err := net.Dial("tcp", e.addr)
	if err != nil {
		t.Fatal(err)
	}
	id := whoami(t, raw)
	c := captureOf(t, e, id, store.CaptureTLSRecords)
	var meta struct {
		Error string `json:"error"`
		Bytes int    `json:"bytes"`
	}
	if err := json.Unmarshal(c.Meta, &meta); err != nil || !strings.Contains(meta.Error, "size limit") || meta.Bytes == 0 || c.Bytes == 0 {
		t.Errorf("tls-records capture = %+v, meta %s", c, c.Meta)
	}
	content, err := e.st.Blobs().Get(context.Background(), c.SHA256)
	if err != nil || len(content) == 0 || content[0] != 0x16 {
		t.Errorf("tls-records content = % x, %v", content[:min(len(content), 8)], err)
	}
}
