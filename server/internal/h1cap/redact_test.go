package h1cap_test

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
)

const (
	token = "t_kq0V3tOy7jL4m2Pz9xWc1eB8rN5sA6dF0gH3iJ7kL2m" // a session token (43 base64url characters)
	vid   = "v_0123456789abcdef0123456789abcdef"
	nonce = "n_00112233445566778899aabbccddeeff"
)

var secrets = []string{token[2:], vid[2:], nonce[2:], "dXNlcjpwYXNzd29yZA==", "auth-cookie-secret", "folded-secret"}

func headWithCredentials() string {
	return "\r\nGET /css/" + nonce + "/1/h/0?x=" + nonce + " HTTP/1.1\r\n" +
		"Host: lab.example\r\n" +
		"COOKIE: nunchi_sid=" + token + "; site_auth=auth-cookie-secret;nunchi_vid=" + vid + "\r\n" +
		"User-Agent: probe/1.0\r\n" +
		"Authorization: Basic dXNlcjpwYXNzd29yZA==\r\n" +
		"Nunchi-Nonce:" + nonce + "\r\n" +
		"Cookie: a=1\r\n" +
		" folded-secret\r\n" +
		"Accept: */*\r\n\r\n"
}

func TestRedactRequestHead(t *testing.T) {
	head := []byte(headWithCredentials())
	out, red := h1cap.DefaultPolicy.Redact(head)
	if len(out) != len(head) {
		t.Fatalf("length %d, want %d", len(out), len(head))
	}
	for _, s := range secrets {
		if bytes.Contains(out, []byte(s)) {
			t.Errorf("%q survived: %s", s, out)
		}
	}
	// Everything a fingerprint reads stays: names with their case and order, the other values.
	before, err := h1cap.ParseRequest(head)
	if err != nil {
		t.Fatal(err)
	}
	after, err := h1cap.ParseRequest(out)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(before.HeaderOrder(), after.HeaderOrder()) || after.Method != "GET" || after.LeadingEmptyLines != 1 {
		t.Errorf("header order %v, want %v", after.HeaderOrder(), before.HeaderOrder())
	}
	want := map[string]string{
		"Host":          "lab.example",
		"User-Agent":    "probe/1.0",
		"Accept":        "*/*",
		"COOKIE":        "nunchi_sid=" + strings.Repeat("x", len(token)) + "; site_auth=" + strings.Repeat("x", 18) + ";nunchi_vid=" + strings.Repeat("x", len(vid)),
		"Authorization": "Basic " + strings.Repeat("x", 20),
		"Nunchi-Nonce":  strings.Repeat("x", len(nonce)),
	}
	for _, h := range after.Headers {
		if w, ok := want[h.Name]; ok && h.Value != w {
			t.Errorf("%s = %q, want %q", h.Name, h.Value, w)
		}
	}
	if after.Target != "/css/n_"+strings.Repeat("x", 32)+"/1/h/0?x=n_"+strings.Repeat("x", 32) {
		t.Errorf("target = %q", after.Target)
	}
	var cookies []string
	for _, r := range red {
		if r.Cookie != "" {
			cookies = append(cookies, r.Cookie)
		}
	}
	if !slices.Equal(cookies, []string{"nunchi_sid", "site_auth", "nunchi_vid", "a"}) || len(red) != 9 {
		t.Errorf("redacted = %+v", red)
	}
}

func TestRedactLeavesOtherHeadsAlone(t *testing.T) {
	for _, head := range []string{
		"GET / HTTP/1.1\r\nHost: lab.example\r\nAccept: */*\r\n\r\n",
		"POST /collect HTTP/1.1\nHost: a\nContent-Type: application/json\n\n",
		"not a request at all",
		"",
	} {
		out, red := h1cap.DefaultPolicy.Redact([]byte(head))
		if string(out) != head || len(red) != 0 {
			t.Errorf("Redact(%q) = %q, %+v", head, out, red)
		}
	}
}

// A head cut off inside a credential still loses the part that was captured.
func TestRedactTruncatedHead(t *testing.T) {
	full := headWithCredentials()
	for cut := 0; cut <= len(full); cut++ {
		head := []byte(full[:cut])
		out, _ := h1cap.DefaultPolicy.Redact(head)
		if len(out) != cut {
			t.Fatalf("cut %d: length %d", cut, len(out))
		}
		for _, s := range secrets {
			if len(s) > 12 && bytes.Contains(out, []byte(s[:12])) {
				t.Errorf("cut %d: a prefix of %q survived", cut, s)
			}
		}
	}
}

// Wrap hands out only the redacted head.
func TestWrapRedactsBeforeHandingOut(t *testing.T) {
	serverSide, clientSide := net.Pipe()
	got := make(chan []byte, 1)
	wrapped := h1cap.Wrap(serverSide, 0, h1cap.DefaultPolicy, func(raw []byte, _ h1cap.Status, redacted []h1cap.Redacted) {
		if len(redacted) == 0 {
			t.Error("nothing reported as redacted")
		}
		got <- raw
	})
	l := &oneConnListener{conn: wrapped, done: make(chan struct{})}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := r.Cookie("nunchi_sid")
		if err != nil || c.Value != token {
			t.Errorf("the handler must still see the real cookie: %v %v", c, err)
		}
		io.WriteString(w, "ok")
	})}
	go srv.Serve(l)
	defer srv.Close()
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) { return clientSide, nil },
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "http://lab.example/session", nil)
	req.AddCookie(&http.Cookie{Name: "nunchi_sid", Value: token})
	resp, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	select {
	case raw := <-got:
		if bytes.Contains(raw, []byte(token)) || !bytes.Contains(raw, []byte("nunchi_sid=xxxx")) {
			t.Errorf("capture = %q", raw)
		}
	case <-ctx.Done():
		t.Fatal("no capture")
	}
}

// RedactValue and RedactTarget hand every span they replace to a single call of the Fill, in
// order, and keep every byte outside the spans. A nil Fill writes Placeholder.
func TestRedactFillsAllSpansAtOnce(t *testing.T) {
	var calls [][][2]int
	fill := func(b []byte, spans [][2]int) {
		calls = append(calls, slices.Clone(spans))
		for _, s := range spans {
			for i := s[0]; i < s[1]; i++ {
				b[i] = '#'
			}
		}
	}
	got, red := h1cap.DefaultPolicy.RedactValue("Cookie", " a=1; b=22;c ;=", fill)
	if got != " a=#; b=##;# ;=" || len(red) != 3 || len(calls) != 1 || !slices.Equal(calls[0], [][2]int{{3, 4}, {8, 10}, {11, 12}}) {
		t.Errorf("cookie: %q, %+v, fill calls %v", got, red, calls)
	}
	calls = nil
	target := "/a/" + nonce + "/b?n=" + nonce
	got, red = h1cap.DefaultPolicy.RedactTarget("request-target", target, fill)
	if got != "/a/n_"+strings.Repeat("#", 32)+"/b?n=n_"+strings.Repeat("#", 32) || len(red) != 2 || len(calls) != 1 || !slices.Equal(calls[0], [][2]int{{5, 37}, {44, 76}}) {
		t.Errorf("target: %q, %+v, fill calls %v", got, red, calls)
	}
	if got, _ := h1cap.DefaultPolicy.RedactValue("authorization", "Bearer abc", nil); got != "Bearer xxx" {
		t.Errorf("nil fill: %q", got)
	}
	calls = nil
	if got, red := h1cap.DefaultPolicy.RedactValue("cookie", " ; ;", fill); got != " ; ;" || red != nil || calls != nil {
		t.Errorf("nothing to replace: %q, %+v, fill calls %v", got, red, calls)
	}
}

func FuzzRedact(f *testing.F) {
	f.Add([]byte(headWithCredentials()))
	f.Add([]byte("GET / HTTP/1.1\r\nCookie: ;;=;a\r\nAuthorization:\r\n\r\n"))
	f.Fuzz(func(t *testing.T, head []byte) {
		planted := append(append([]byte("GET / HTTP/1.1\r\nCookie: s="), token...), "\r\n"...)
		for _, in := range [][]byte{head, append(planted, head...)} {
			out, _ := h1cap.DefaultPolicy.Redact(in)
			if len(out) != len(in) {
				t.Fatalf("length %d, want %d", len(out), len(in))
			}
			again, _ := h1cap.DefaultPolicy.Redact(out)
			if !bytes.Equal(again, out) {
				t.Fatalf("redaction is not idempotent: %q -> %q", out, again)
			}
			h1cap.ParseRequest(out)
		}
		out, _ := h1cap.DefaultPolicy.Redact(append(planted, head...))
		if bytes.Contains(out[:len(planted)], []byte(token)) {
			t.Fatalf("the planted token survived: %q", out)
		}
	})
}
