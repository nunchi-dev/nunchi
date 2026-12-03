package h2cap_test

import (
	"bytes"
	"context"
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
	"golang.org/x/net/http2/hpack"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap/h2test"
)

const (
	token = "t_kq0V3tOy7jL4m2Pz9xWc1eB8rN5sA6dF0gH3iJ7kL2m"
	nonce = "n_00112233445566778899aabbccddeeff"
)

var secrets = []string{token[2:], nonce[2:], "site-secret-value", "Zm9vOmJhcg==", "\x01\x02\x7f"}

func credentialFields() []h2test.Header {
	return []h2test.Header{
		{Name: ":method", Value: "GET"},
		{Name: ":authority", Value: "lab.example"},
		{Name: ":scheme", Value: "https"},
		{Name: ":path", Value: "/css/" + nonce + "/1/h/0"},
		{Name: "cookie", Value: "nunchi_sid=" + token},
		{Name: "cookie", Value: "site=site-secret-value; raw=\x01\x02\x7f"},
		{Name: "authorization", Value: "Basic Zm9vOmJhcg=="},
		{Name: "nunchi-nonce", Value: nonce},
		{Name: "user-agent", Value: "probe/1.0"},
	}
}

func credCapture(split int) []byte {
	second := []h2test.Header{
		{Name: ":method", Value: "GET"}, {Name: ":authority", Value: "lab.example"}, {Name: ":scheme", Value: "https"},
		{Name: ":path", Value: "/two"}, {Name: "cookie", Value: "nunchi_sid=" + token}, {Name: "cookie", Value: "late=site-secret-value"},
	}
	return h2test.Preface(
		h2test.Settings(1, 65536, 4, 6291456),
		h2test.WindowUpdate(0, 15663105),
		h2test.Headers(1, true, nil, split, credentialFields()...),
		h2test.Headers(3, true, nil, split, second...),
	)
}

func TestRedactHeaderBlocks(t *testing.T) {
	for _, split := range []int{0, 7} {
		raw := credCapture(split)
		out, red, dropped := h2cap.Redact(raw, h1cap.DefaultPolicy)
		if dropped != 0 || len(out) != len(raw) {
			t.Fatalf("split %d: dropped %d, length %d of %d", split, dropped, len(out), len(raw))
		}
		before, _ := h2cap.ParsePreface(raw)
		after, err := h2cap.ParsePreface(out)
		if err != nil || len(after.Errors) != 0 {
			t.Fatalf("split %d: redacted capture does not decode: %v %v", split, err, after.Errors)
		}
		if !slices.Equal(before.Frames, after.Frames) || !slices.Equal(before.Headers.Representations, after.Headers.Representations) {
			t.Errorf("split %d: frames or representations changed", split)
		}
		for i, f := range after.Headers.Fields {
			orig := before.Headers.Fields[i]
			if f.Name != orig.Name || len(f.Value) != len(orig.Value) {
				t.Errorf("split %d: field %d = %q %d bytes, want %q %d bytes", split, i, f.Name, len(f.Value), orig.Name, len(orig.Value))
			}
			for _, s := range secrets {
				if strings.Contains(f.Value, s) {
					t.Errorf("split %d: %s still holds %q", split, f.Name, s)
				}
			}
			switch f.Name {
			case ":method", ":authority", ":scheme", "user-agent":
				if f.Value != orig.Value {
					t.Errorf("split %d: %s changed to %q", split, f.Name, f.Value)
				}
			case "cookie":
				if !strings.HasPrefix(f.Value, "nunchi_sid=") && !strings.HasPrefix(f.Value, "site=") {
					t.Errorf("split %d: cookie name lost: %q", split, f.Value)
				}
			case "authorization":
				if !strings.HasPrefix(f.Value, "Basic ") {
					t.Errorf("split %d: scheme lost: %q", split, f.Value)
				}
			case ":path":
				if !strings.HasPrefix(f.Value, "/css/n_") || !strings.HasSuffix(f.Value, "/1/h/0") {
					t.Errorf("split %d: path = %q", split, f.Value)
				}
			}
		}
		// The second request's literals are redacted too; what it takes from the dynamic table
		// holds the redacted value.
		for _, s := range secrets[:3] {
			if bytes.Contains(out, []byte(s)) {
				t.Errorf("split %d: %q survived in the bytes", split, s)
			}
		}
		var cookies []string
		for _, r := range red {
			cookies = append(cookies, r.Field+"/"+r.Cookie)
		}
		if !slices.Contains(cookies, "cookie/nunchi_sid") || !slices.Contains(cookies, "cookie/late") || !slices.Contains(cookies, ":path/") || !slices.Contains(cookies, "nunchi-nonce/") {
			t.Errorf("split %d: redacted = %v", split, cookies)
		}
		if again, _, _ := h2cap.Redact(out, h1cap.DefaultPolicy); !bytes.Equal(again, out) {
			t.Errorf("split %d: redaction is not idempotent", split)
		}
	}
}

func TestRedactLeavesOrdinaryCapturesAlone(t *testing.T) {
	for _, raw := range [][]byte{h2test.Chrome(), h2test.FirefoxLegacy(), []byte("not h2"), nil} {
		out, red, dropped := h2cap.Redact(raw, h1cap.DefaultPolicy)
		if !bytes.Equal(out, raw) || len(red) != 0 || dropped != 0 {
			t.Errorf("Redact changed a capture without credentials: %d entries, %d dropped", len(red), dropped)
		}
	}
}

// A header block that cannot be decoded is dropped with what follows: its bytes may hold a
// credential nobody can locate.
func TestRedactDropsUndecodableBlocks(t *testing.T) {
	good := h2test.Preface(h2test.Settings(1, 65536))
	full := credCapture(0)
	headersAt := len(good)
	cases := map[string][]byte{
		"cut before END_HEADERS": h2test.Preface(h2test.Settings(1, 65536), h2test.Headers(1, true, nil, 20, credentialFields()...))[:headersAt+9+20],
		"malformed HPACK":        append(bytes.Clone(good), 0, 0, 3, h2cap.FrameHeaders, h2cap.FlagEndHeaders|h2cap.FlagEndStream, 0, 0, 0, 1, 0xff, 0xff, 0xff),
		"stray CONTINUATION":     append(bytes.Clone(good), 0, 0, 1, h2cap.FrameContinuation, h2cap.FlagEndHeaders, 0, 0, 0, 1, 0x82),
		"partial frame":          full[:len(full)-3],
	}
	for name, raw := range cases {
		out, _, dropped := h2cap.Redact(raw, h1cap.DefaultPolicy)
		if len(out)+dropped != len(raw) || dropped == 0 {
			t.Errorf("%s: kept %d, dropped %d of %d", name, len(out), dropped, len(raw))
		}
		if bytes.Contains(out, []byte(token)) || bytes.Contains(out, []byte(nonce[2:])) {
			t.Errorf("%s: a credential survived", name)
		}
		if _, err := h2cap.ParsePreface(out); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// Wrap hands out only the redacted capture, while the server sees the real request.
func TestWrapRedactsBeforeHandingOut(t *testing.T) {
	serverSide, clientSide := net.Pipe()
	var (
		mu   sync.Mutex
		raw  []byte
		red  []h1cap.Redacted
		done = make(chan struct{})
	)
	wrapped := h2cap.Wrap(serverSide, 0, h1cap.DefaultPolicy, func(b []byte, _ h2cap.Status, r []h1cap.Redacted, _ int) {
		mu.Lock()
		raw, red = b, r
		mu.Unlock()
		close(done)
	})
	srv := &http2.Server{}
	go srv.ServeConn(wrapped, &http2.ServeConnOpts{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, err := r.Cookie("nunchi_sid"); err != nil || c.Value != token {
			t.Errorf("the handler must still see the real cookie: %v %v", c, err)
		}
		io.WriteString(w, "ok")
	})})
	cc, err := (&http2.Transport{AllowHTTP: true}).NewClientConn(clientSide)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://lab.example/p/"+nonce+"/1", nil)
	req.AddCookie(&http.Cookie{Name: "nunchi_sid", Value: token})
	resp, err := cc.RoundTrip(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("no capture")
	}
	mu.Lock()
	defer mu.Unlock()
	p, err := h2cap.ParsePreface(raw)
	if err != nil || p.Headers == nil || len(red) < 2 {
		t.Fatalf("capture: %v, %d redactions", err, len(red))
	}
	for _, f := range p.Headers.Fields {
		if strings.Contains(f.Value, token[2:]) || strings.Contains(f.Value, nonce[2:]) {
			t.Errorf("%s = %q", f.Name, f.Value)
		}
	}
}

// huffmanHeaders is a capture of a preface, an empty SETTINGS frame and a HEADERS frame that ends
// its stream and holds the fields as literals without indexing, with literal names and
// Huffman-coded values, whether or not Huffman coding makes a value shorter. Names and coded
// values must be shorter than 127 bytes.
func huffmanHeaders(fields ...h2test.Header) []byte {
	var block []byte
	for _, f := range fields {
		v := hpack.AppendHuffmanString(nil, f.Value)
		if len(f.Name) >= 127 || len(v) >= 127 {
			panic("huffmanHeaders: field too long")
		}
		block = append(block, 0x00, byte(len(f.Name)))
		block = append(block, f.Name...)
		block = append(block, 0x80|byte(len(v)))
		block = append(block, v...)
	}
	return h2test.Preface(h2test.Settings(), func(fr *http2.Framer, _ *hpack.Encoder, _ *bytes.Buffer) error {
		return fr.WriteHeaders(http2.HeadersFrameParam{StreamID: 1, BlockFragment: block, EndStream: true, EndHeaders: true})
	})
}

// forbiddenPlaceholders are the bytes a placeholder must never be: whitespace, line breaks and the
// separators of cookies and header values. A second Redact would read them as structure (trimmed
// space, a scheme boundary, a cookie separator) and replace something else.
const forbiddenPlaceholders = " \t\r\n\v\f;,=\""

// checkRedactedBytes redacts in twice and checks that the second pass changes nothing and that
// every byte the first pass replaced became a byte outside forbiddenPlaceholders.
func checkRedactedBytes(t *testing.T, name string, in []byte) {
	t.Helper()
	out, _, dropped := h2cap.Redact(in, h1cap.DefaultPolicy)
	if dropped != 0 {
		t.Fatalf("%s: %d bytes dropped", name, dropped)
	}
	if again, _, d := h2cap.Redact(out, h1cap.DefaultPolicy); d != 0 || !bytes.Equal(again, out) {
		t.Errorf("%s: redaction is not idempotent", name)
	}
	before, _ := h2cap.ParsePreface(in)
	after, err := h2cap.ParsePreface(out)
	if err != nil || len(after.Errors) != 0 || len(after.Headers.Fields) != len(before.Headers.Fields) {
		t.Fatalf("%s: the redacted capture does not decode: %v %v", name, err, after.Errors)
	}
	for i, f := range after.Headers.Fields {
		orig := before.Headers.Fields[i].Value
		if len(f.Value) != len(orig) {
			t.Fatalf("%s: %s has %d bytes, want %d", name, f.Name, len(f.Value), len(orig))
		}
		for k := range len(f.Value) {
			if f.Value[k] != orig[k] && strings.IndexByte(forbiddenPlaceholders, f.Value[k]) >= 0 {
				t.Errorf("%s: %s byte %d %#02x became %q", name, f.Name, k, orig[k], f.Value[k])
			}
		}
	}
}

// The bytes whose HPACK Huffman code is 24 or 30 bits long (HTAB, LF, CR and high bytes such as
// 0xed) have no printable placeholder of the same length. None of them may be replaced by
// whitespace: "Bearer \xed" redacted to "Bearer \t" lost its scheme on a second pass.
func TestRedactPlaceholdersAreNeverSeparators(t *testing.T) {
	checkRedactedBytes(t, `authorization: Bearer \xed`, huffmanHeaders(h2test.Header{Name: "authorization", Value: "Bearer \xed"}))
	for c := range 256 {
		b := string([]byte{byte(c)})
		checkRedactedBytes(t, fmt.Sprintf("byte %#02x", c), huffmanHeaders(
			h2test.Header{Name: "authorization", Value: "Bearer " + b},
			h2test.Header{Name: "cookie", Value: "k=" + b + "; j=" + b + b},
			h2test.Header{Name: "nunchi-nonce", Value: b},
		))
	}
}

func FuzzRedact(f *testing.F) {
	f.Add(credCapture(0))
	f.Add(credCapture(5))
	f.Add(h2test.Chrome())
	f.Add(huffmanHeaders(h2test.Header{Name: "authorization", Value: "Bearer \xed"}))
	f.Fuzz(func(t *testing.T, in []byte) {
		out, _, dropped := h2cap.Redact(in, h1cap.DefaultPolicy)
		if len(out)+dropped != len(in) || !bytes.Equal(out, out[:len(out)]) {
			t.Fatalf("kept %d and dropped %d of %d bytes", len(out), dropped, len(in))
		}
		if again, _, d := h2cap.Redact(out, h1cap.DefaultPolicy); d != 0 || !bytes.Equal(again, out) {
			t.Fatalf("redaction is not idempotent")
		}
		if p, err := h2cap.ParsePreface(out); err == nil && p.TrailingBytes != 0 {
			t.Fatalf("a partial frame was kept")
		}
		planted := credCapture(0)
		withTail, _, _ := h2cap.Redact(append(bytes.Clone(planted), in...), h1cap.DefaultPolicy)
		if bytes.Contains(withTail[:min(len(withTail), len(planted))], []byte(token[2:])) {
			t.Fatalf("the planted token survived")
		}
	})
}
