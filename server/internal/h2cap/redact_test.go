package h2cap_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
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
		out, report, dropped := h2cap.Redact(raw, h1cap.DefaultPolicy)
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
		for _, r := range report.Redacted {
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
		out, report, dropped := h2cap.Redact(raw, h1cap.DefaultPolicy)
		if !bytes.Equal(out, raw) || len(report.Redacted) != 0 || report.Omitted != (h1cap.Omitted{}) || dropped != 0 {
			t.Errorf("Redact changed a capture without credentials: %+v, %d dropped", report, dropped)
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
		out, report, dropped := h2cap.Redact(raw, h1cap.DefaultPolicy)
		if len(out)+dropped != len(raw) || dropped == 0 {
			t.Errorf("%s: kept %d, dropped %d of %d", name, len(out), dropped, len(raw))
		}
		// The values of a dropped block are not reported: only "partial frame" keeps a block,
		// the first request's, with six replaced values.
		want := 0
		if name == "partial frame" {
			want = 6
		}
		if len(report.Redacted) != want {
			t.Errorf("%s: %d values reported, want %d", name, len(report.Redacted), want)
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
		red  h1cap.Report
		done = make(chan struct{})
	)
	wrapped := h2cap.Wrap(serverSide, 0, h1cap.DefaultPolicy, func(b []byte, _ h2cap.Status, r h1cap.Report, _ int) {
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
	if err != nil || p.Headers == nil || len(red.Redacted) < 2 {
		t.Fatalf("capture: %v, report %+v", err, red)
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
func huffmanHeaders(fields ...h2test.Header) []byte { return literalHeaders(true, fields...) }

// literalHeaders is huffmanHeaders with values that are Huffman-coded only if huff.
func literalHeaders(huff bool, fields ...h2test.Header) []byte {
	var block []byte
	for _, f := range fields {
		v, flag := []byte(f.Value), byte(0)
		if huff {
			v, flag = hpack.AppendHuffmanString(nil, f.Value), 0x80
		}
		if len(f.Name) >= 127 || len(v) >= 127 {
			panic("literalHeaders: field too long")
		}
		block = append(block, 0x00, byte(len(f.Name)))
		block = append(block, f.Name...)
		block = append(block, flag|byte(len(v)))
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

// The fill of a Huffman-coded literal depends on the layout alone: two secrets with as many
// characters, whose literals take as many bytes, redact to the same bytes, whatever the code
// length of each of their characters. A placeholder per character with that character's code
// length kept its code-length class, a partial verifier of low-entropy secrets.
func TestRedactHuffmanFillHidesTheCharacters(t *testing.T) {
	reverse := func(s string) string {
		b := []byte(s)
		slices.Reverse(b)
		return string(b)
	}
	const tag = "-abcdefghij234567"
	cases := []struct {
		name string
		a, b []h2test.Header
	}{
		{"basic credentials",
			[]h2test.Header{{Name: "authorization", Value: "Basic dXNlcjpwYXNzd29yZA=="}},
			[]h2test.Header{{Name: "authorization", Value: "Basic " + reverse("dXNlcjpwYXNzd29yZA==")}}},
		{"cookies of other services",
			[]h2test.Header{{Name: "cookie", Value: "uid=4821973; lang=ko; theme=dark; pin=0420"}},
			[]h2test.Header{{Name: "cookie", Value: "uid=3791284; lang=ok; theme=krad; pin=8801"}}},
		{"page nonces",
			[]h2test.Header{{Name: ":path", Value: "/cp/" + nonce + tag + "/1/h/5"}, {Name: "nunchi-nonce", Value: nonce}},
			[]h2test.Header{{Name: ":path", Value: "/cp/n_0f1e2d3c4b5a69788796a5b4c3d2e1f0" + tag + "/1/h/5"}, {Name: "nunchi-nonce", Value: "n_" + reverse(nonce[2:])}}},
	}
	for _, tc := range cases {
		for i := range tc.a {
			a, b := tc.a[i].Value, tc.b[i].Value
			if a == b || len(a) != len(b) || hpack.HuffmanEncodeLength(a) != hpack.HuffmanEncodeLength(b) {
				t.Fatalf("%s: test values %q and %q differ in length or Huffman bytes", tc.name, a, b)
			}
		}
		inA, inB := huffmanHeaders(tc.a...), huffmanHeaders(tc.b...)
		outA, _, _ := h2cap.Redact(inA, h1cap.DefaultPolicy)
		outB, _, _ := h2cap.Redact(inB, h1cap.DefaultPolicy)
		if bytes.Equal(outA, inA) || !bytes.Equal(outA, outB) {
			t.Errorf("%s: the redacted bytes depend on the secret", tc.name)
		}
		checkRedactedBytes(t, tc.name, inA)
	}

	// Session tokens: every token whose cookie literal takes as many bytes redacts the same way.
	rng := rand.New(rand.NewPCG(1, 2))
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	byBytes := map[uint64][]byte{}
	for range 1000 {
		tok := make([]byte, 43)
		for i := range tok {
			tok[i] = alphabet[rng.IntN(len(alphabet))]
		}
		v := "nunchi_sid=t_" + string(tok)
		out, _, _ := h2cap.Redact(huffmanHeaders(h2test.Header{Name: "cookie", Value: v}), h1cap.DefaultPolicy)
		n := hpack.HuffmanEncodeLength(v)
		if prev, ok := byBytes[n]; ok && !bytes.Equal(prev, out) {
			t.Fatalf("two tokens whose literals take %d bytes redact differently", n)
		}
		byBytes[n] = out
	}
	if len(byBytes) < 3 {
		t.Errorf("only %d literal lengths: the tokens do not vary enough", len(byBytes))
	}
}

// headerBlocks decodes every header block of a capture with one HPACK decoder, as the server does.
// The captures of these tests have neither padding nor priority.
func headerBlocks(t *testing.T, capture []byte) [][]hpack.HeaderField {
	t.Helper()
	dec := hpack.NewDecoder(4096, nil)
	var blocks [][]hpack.HeaderField
	var block []byte
	for rest := capture[len(h2cap.ClientPreface):]; len(rest) >= 9; {
		n := int(rest[0])<<16 | int(rest[1])<<8 | int(rest[2])
		typ, flags, payload := rest[3], rest[4], rest[9:9+n]
		rest = rest[9+n:]
		if typ != h2cap.FrameHeaders && typ != h2cap.FrameContinuation {
			continue
		}
		block = append(block, payload...)
		if flags&h2cap.FlagEndHeaders != 0 {
			fields, err := dec.DecodeFull(block)
			if err != nil {
				t.Fatalf("header block %d: %v", len(blocks), err)
			}
			blocks, block = append(blocks, fields), nil
		}
	}
	return blocks
}

// Redaction keeps every size the HPACK dynamic table counts. The table here holds exactly the
// three entries the first block inserts, and later fields of that block and of the next refer to
// them by index: they would find another entry, or none, if a redacted value changed length.
func TestRedactKeepsDynamicTableIndexes(t *testing.T) {
	path, cookie, agent := "/cp/"+nonce+"-abcdefghij234567/1/h/5", "nunchi_sid="+token, "probe/1.0"
	size := 32 + len(":path") + len(path) + 32 + len("cookie") + len(cookie) + 32 + len("user-agent") + len(agent)
	// incremental is a literal with incremental indexing, a static name and a Huffman-coded value.
	incremental := func(name byte, value string) []byte {
		v := hpack.AppendHuffmanString(nil, value)
		return append([]byte{0x40 | name, 0x80 | byte(len(v))}, v...)
	}
	update := []byte{0x3f, byte(size-31)&0x7f | 0x80, byte(size-31) >> 7} // a table of size bytes
	if size-31 >= 1<<14 || size-31 < 1<<7 {
		t.Fatalf("table size %d does not take two continuation bytes", size)
	}
	first := slices.Concat(update, []byte{0x82}, incremental(4, path), incremental(32, cookie), incremental(58, agent),
		[]byte{0x80 | 63, 0x80 | 64}) // the cookie and :path entries, from the dynamic table
	second := []byte{0x82, 0x80 | 64, 0x80 | 63, 0x80 | 62}
	headers := func(stream uint32, block []byte) h2test.Frame {
		return func(fr *http2.Framer, _ *hpack.Encoder, _ *bytes.Buffer) error {
			return fr.WriteHeaders(http2.HeadersFrameParam{StreamID: stream, BlockFragment: block, EndStream: true, EndHeaders: true})
		}
	}
	raw := h2test.Preface(h2test.Settings(), headers(1, first), headers(3, second))
	out, _, dropped := h2cap.Redact(raw, h1cap.DefaultPolicy)
	if dropped != 0 || len(out) != len(raw) {
		t.Fatalf("dropped %d, length %d of %d", dropped, len(out), len(raw))
	}
	before, after := headerBlocks(t, raw), headerBlocks(t, out)
	if len(after) != 2 || len(after[0]) != 6 || len(after[1]) != 4 {
		t.Fatalf("blocks = %v", after)
	}
	redactedPath, redactedCookie := after[0][1].Value, after[0][2].Value
	if redactedPath == path || redactedCookie == cookie || len(redactedPath) != len(path) || len(redactedCookie) != len(cookie) {
		t.Fatalf(":path %q and cookie %q are not redacted in place", redactedPath, redactedCookie)
	}
	want := [][]string{
		{"GET", redactedPath, redactedCookie, agent, redactedCookie, redactedPath},
		{"GET", redactedPath, redactedCookie, agent},
	}
	for b := range after {
		for i, f := range after[b] {
			if f.Name != before[b][i].Name || f.Value != want[b][i] {
				t.Errorf("block %d field %d = %s: %q, want %s: %q", b, i, f.Name, f.Value, before[b][i].Name, want[b][i])
			}
		}
	}
}

// A CSS probe hit made from a probe host carries the page nonce in :path, in the Referer (the
// stylesheet's URL, which the browser sends with each hit), and in DNS-label form in :authority
// and Origin. None of it may reach the store, whether the literals are Huffman-coded or not.
func TestRedactProbeHit(t *testing.T) {
	const tag = "-abcdefghij234567"
	hex := nonce[2:]
	fields := []h2test.Header{
		{Name: ":method", Value: "GET"},
		{Name: ":authority", Value: "n-" + hex + tag + ".r.probe.example"},
		{Name: ":scheme", Value: "https"},
		{Name: ":path", Value: "/cp/n_" + hex + tag + "/1/h/5"},
		{Name: "accept", Value: "text/css,*/*;q=0.1"},
		{Name: "referer", Value: "https://capture.example/cp/n_" + hex + tag + "/1/s.css"},
		{Name: "origin", Value: "https://n-" + hex + tag + ".r.probe.example"},
	}
	for _, huff := range []bool{false, true} {
		name := fmt.Sprintf("huffman %v", huff)
		in := literalHeaders(huff, fields...)
		out, report, dropped := h2cap.Redact(in, h1cap.DefaultPolicy)
		p, err := h2cap.ParsePreface(out)
		if dropped != 0 || len(out) != len(in) || err != nil || len(p.Errors) != 0 || len(p.Headers.Fields) != len(fields) {
			t.Fatalf("%s: dropped %d, %d of %d bytes: %v %v", name, dropped, len(out), len(in), err, p.Errors)
		}
		// Only the nonce's digits change, each into a placeholder: 'x', or '0' and '_' (the
		// shortest Huffman codes) in a Huffman-coded literal.
		placeholders := "x"
		if huff {
			placeholders = "0_"
		}
		for i, f := range p.Headers.Fields {
			mask := strings.ReplaceAll(fields[i].Value, hex, strings.Repeat("?", len(hex)))
			ok := len(f.Value) == len(mask) && !strings.Contains(f.Value, hex)
			for k := 0; ok && k < len(mask); k++ {
				ok = f.Value[k] == mask[k] || mask[k] == '?' && strings.IndexByte(placeholders, f.Value[k]) >= 0
			}
			if !ok {
				t.Errorf("%s: %s = %q", name, f.Name, f.Value)
			}
		}
		var got []string
		for _, r := range report.Redacted {
			got = append(got, fmt.Sprintf("%s/%d", r.Field, r.Length))
		}
		if want := []string{":authority/32", ":path/32", "referer/32", "origin/32"}; !slices.Equal(got, want) {
			t.Errorf("%s: report %v, want %v", name, got, want)
		}
		checkRedactedBytes(t, name, in)
	}
}

// One Huffman-coded cookie literal that spans HEADERS and CONTINUATION frames, in a capture at the
// size limit, holds 40,000 cookies. Every one is replaced, but the report lists only the first
// h1cap.MaxRedacted and counts the others, so the capture's meta stays small.
func TestWrapReportIsBoundedAtTheCaptureLimit(t *testing.T) {
	build := func(crumbs int) []byte {
		return h2test.Preface(h2test.Settings(), h2test.Headers(1, true, nil, 16384,
			h2test.Header{Name: ":method", Value: "GET"},
			h2test.Header{Name: ":authority", Value: "lab.example"},
			h2test.Header{Name: ":scheme", Value: "https"},
			h2test.Header{Name: ":path", Value: "/session"},
			h2test.Header{Name: "cookie", Value: "nunchi_sid=" + token + strings.Repeat(";a", crumbs)},
		))
	}
	crumbs := (h2cap.DefaultMaxCapture - len(build(0))) * 8 / 13 // "a;" takes 13 bits
	for len(build(crumbs)) > h2cap.DefaultMaxCapture {
		crumbs--
	}
	raw := build(crumbs)
	before, err := h2cap.ParsePreface(raw)
	if err != nil || len(raw) < h2cap.DefaultMaxCapture-8 || len(before.Frames) != 5 || before.Frames[4].Type != h2cap.FrameContinuation {
		t.Fatalf("capture of %d bytes: %v %+v", len(raw), err, before)
	}

	serverSide, clientSide := net.Pipe()
	type capture struct {
		raw     []byte
		status  h2cap.Status
		report  h1cap.Report
		dropped int
	}
	got := make(chan capture, 1)
	wrapped := h2cap.Wrap(serverSide, 0, h1cap.DefaultPolicy, func(b []byte, s h2cap.Status, r h1cap.Report, dropped int) {
		got <- capture{b, s, r, dropped}
	})
	go func() {
		clientSide.Write(raw)
		clientSide.Close()
	}()
	io.Copy(io.Discard, wrapped)
	wrapped.Close()
	c := <-got

	if c.status != h2cap.StatusComplete || len(c.raw) != len(raw) || c.dropped != 0 {
		t.Fatalf("status %q, %d of %d bytes, %d dropped", c.status, len(c.raw), len(raw), c.dropped)
	}
	// The cookie field is larger than h2cap.MaxHeaderListSize, so the decoded view leaves it out
	// and counts it; the redacted bytes are read with a decoder of their own.
	p, err := h2cap.ParsePreface(c.raw)
	if err != nil || len(p.Errors) != 0 || len(p.Headers.Fields) != 4 || p.Headers.FieldsOmitted != 1 {
		t.Fatalf("the redacted capture does not decode: %v %v", err, p.Errors)
	}
	blocks := headerBlocks(t, c.raw)
	if len(blocks) != 1 || len(blocks[0]) != 5 {
		t.Fatalf("%d header blocks", len(blocks))
	}
	if v := blocks[0][4].Value; len(v) != len("nunchi_sid=")+len(token)+2*crumbs || strings.Contains(v, token[2:]) ||
		strings.Contains(v, "a") || strings.Count(v, ";") != crumbs {
		t.Errorf("not every cookie value was replaced")
	}
	listed := h1cap.MaxRedacted - 1 // after nunchi_sid
	if len(c.report.Redacted) != h1cap.MaxRedacted || c.report.Redacted[0] != (h1cap.Redacted{Field: "cookie", Cookie: "nunchi_sid", Length: len(token)}) ||
		c.report.Omitted != (h1cap.Omitted{Values: crumbs - listed, Length: crumbs - listed}) {
		t.Errorf("report: %d entries, first %+v, omitted %+v", len(c.report.Redacted), c.report.Redacted[0], c.report.Omitted)
	}
	meta, err := json.Marshal(map[string]any{"status": c.status, "redacted": c.report.Redacted, "redactedOmitted": c.report.Omitted})
	if err != nil || len(meta) > 4<<10 {
		t.Errorf("meta of %d bytes: %v", len(meta), err)
	}
}

func FuzzRedact(f *testing.F) {
	f.Add(credCapture(0))
	f.Add(credCapture(5))
	f.Add(h2test.Chrome())
	f.Add(huffmanHeaders(h2test.Header{Name: "authorization", Value: "Bearer \xed"}))
	f.Add(huffmanHeaders(h2test.Header{Name: ":authority", Value: "n-" + nonce[2:] + "-abcdefghij234567.r.probe.example"},
		h2test.Header{Name: "referer", Value: "https://capture.example/cp/" + nonce + "-abcdefghij234567/1/s.css"}))
	f.Fuzz(func(t *testing.T, in []byte) {
		out, report, dropped := h2cap.Redact(in, h1cap.DefaultPolicy)
		if len(out)+dropped != len(in) || !bytes.Equal(out, out[:len(out)]) {
			t.Fatalf("kept %d and dropped %d of %d bytes", len(out), dropped, len(in))
		}
		if len(report.Redacted) > h1cap.MaxRedacted || report.Omitted.Values > 0 && len(report.Redacted) < h1cap.MaxRedacted {
			t.Fatalf("report: %d entries, omitted %+v", len(report.Redacted), report.Omitted)
		}
		for _, e := range report.Redacted {
			if len(e.Cookie) > h1cap.MaxCookieName {
				t.Fatalf("cookie name of %d bytes", len(e.Cookie))
			}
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
