package h1cap_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"regexp"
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
	out, report := h1cap.DefaultPolicy.Redact(head)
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
	for _, r := range report.Redacted {
		if r.Cookie != "" {
			cookies = append(cookies, r.Cookie)
		}
	}
	if !slices.Equal(cookies, []string{"nunchi_sid", "site_auth", "nunchi_vid", "a"}) || len(report.Redacted) != 9 || report.Omitted != (h1cap.Omitted{}) {
		t.Errorf("report = %+v", report)
	}
}

func TestRedactLeavesOtherHeadsAlone(t *testing.T) {
	for _, head := range []string{
		"GET / HTTP/1.1\r\nHost: lab.example\r\nAccept: */*\r\n\r\n",
		"POST /collect HTTP/1.1\nHost: a\nContent-Type: application/json\n\n",
		"not a request at all",
		"",
	} {
		out, report := h1cap.DefaultPolicy.Redact([]byte(head))
		if string(out) != head || len(report.Redacted) != 0 || report.Omitted != (h1cap.Omitted{}) {
			t.Errorf("Redact(%q) = %q, %+v", head, out, report)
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
	wrapped := h1cap.Wrap(serverSide, 0, h1cap.DefaultPolicy, func(raw []byte, _ h1cap.Status, report h1cap.Report) {
		if len(report.Redacted) == 0 {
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
	var report h1cap.Report
	got := h1cap.DefaultPolicy.RedactValue("Cookie", " a=1; b=22;c ;=", fill, &report)
	if got != " a=#; b=##;# ;=" || len(report.Redacted) != 3 || len(calls) != 1 || !slices.Equal(calls[0], [][2]int{{3, 4}, {8, 10}, {11, 12}}) {
		t.Errorf("cookie: %q, %+v, fill calls %v", got, report, calls)
	}
	calls, report = nil, h1cap.Report{}
	target := "/a/" + nonce + "/b?n=" + nonce
	got = h1cap.DefaultPolicy.RedactTarget("request-target", target, fill, &report)
	if got != "/a/n_"+strings.Repeat("#", 32)+"/b?n=n_"+strings.Repeat("#", 32) || len(report.Redacted) != 2 || len(calls) != 1 || !slices.Equal(calls[0], [][2]int{{5, 37}, {44, 76}}) {
		t.Errorf("target: %q, %+v, fill calls %v", got, report, calls)
	}
	if got := h1cap.DefaultPolicy.RedactValue("authorization", "Bearer abc", nil, nil); got != "Bearer xxx" {
		t.Errorf("nil fill: %q", got)
	}
	calls, report = nil, h1cap.Report{}
	if got := h1cap.DefaultPolicy.RedactValue("cookie", " ; ;", fill, &report); got != " ; ;" || report.Redacted != nil || calls != nil {
		t.Errorf("nothing to replace: %q, %+v, fill calls %v", got, report, calls)
	}
}

// checkReport checks that a report is bounded as Report documents: at most MaxRedacted entries,
// values counted in Omitted only past a full list, and cookie names cut to MaxCookieName bytes.
func checkReport(t *testing.T, r h1cap.Report) {
	t.Helper()
	if len(r.Redacted) > h1cap.MaxRedacted || r.Omitted.Values > 0 && len(r.Redacted) < h1cap.MaxRedacted ||
		r.Omitted.Values < 0 || r.Omitted.Length < r.Omitted.Values {
		t.Fatalf("report: %d entries, omitted %+v", len(r.Redacted), r.Omitted)
	}
	for _, e := range r.Redacted {
		if len(e.Cookie) > h1cap.MaxCookieName || e.Length <= 0 {
			t.Fatalf("entry %+v", e)
		}
	}
}

// A head at the size limit can hold 16,000 cookies. Every one is replaced, but the report lists
// only the first MaxRedacted and counts the others, so the capture's meta stays small.
func TestWrapReportIsBoundedAtTheHeadLimit(t *testing.T) {
	head := "POST /session HTTP/1.1\r\nHost: lab.example\r\nCookie: nunchi_sid=" + token
	crumbs := (h1cap.DefaultMaxHead - len(head) - len("\r\n\r\n")) / 2
	head += strings.Repeat(";a", crumbs)
	head += strings.Repeat(" ", h1cap.DefaultMaxHead-len(head)-len("\r\n\r\n")) + "\r\n\r\n"
	if len(head) != h1cap.DefaultMaxHead {
		t.Fatalf("head of %d bytes", len(head))
	}

	serverSide, clientSide := net.Pipe()
	type capture struct {
		raw    []byte
		status h1cap.Status
		report h1cap.Report
	}
	got := make(chan capture, 1)
	wrapped := h1cap.Wrap(serverSide, 0, h1cap.DefaultPolicy, func(raw []byte, s h1cap.Status, r h1cap.Report) {
		got <- capture{raw, s, r}
	})
	go func() {
		clientSide.Write([]byte(head))
		clientSide.Close()
	}()
	io.Copy(io.Discard, wrapped)
	wrapped.Close()
	c := <-got

	if c.status != h1cap.StatusComplete || len(c.raw) != len(head) {
		t.Fatalf("status %q, %d of %d bytes", c.status, len(c.raw), len(head))
	}
	if bytes.Contains(c.raw, []byte(token[2:])) || bytes.Contains(c.raw, []byte(";a")) || bytes.Count(c.raw, []byte(";x")) != crumbs {
		t.Errorf("not every cookie value was replaced")
	}
	checkReport(t, c.report)
	listed := h1cap.MaxRedacted - 1 // after nunchi_sid
	if len(c.report.Redacted) != h1cap.MaxRedacted || c.report.Redacted[0] != (h1cap.Redacted{Field: "Cookie", Cookie: "nunchi_sid", Length: len(token)}) ||
		c.report.Omitted != (h1cap.Omitted{Values: crumbs - listed, Length: crumbs - listed}) {
		t.Errorf("report: %d entries, first %+v, omitted %+v", len(c.report.Redacted), c.report.Redacted[0], c.report.Omitted)
	}
	meta, err := json.Marshal(map[string]any{"status": c.status, "redacted": c.report.Redacted, "redactedOmitted": c.report.Omitted})
	if err != nil || len(meta) > 4<<10 {
		t.Errorf("meta of %d bytes: %v", len(meta), err)
	}
}

// probeHit is the head of a CSS probe hit made from a probe host: the page nonce sits in the
// target, in the Referer (the stylesheet's URL, which the browser sends with each hit), and in
// DNS-label form in Host and Origin.
func probeHit() string {
	const tag = "-abcdefghij234567"
	hex := nonce[2:]
	return "GET /cp/n_" + hex + tag + "/1/h/5 HTTP/1.1\r\n" +
		"Host: n-" + hex + tag + ".r.probe.example\r\n" +
		"User-Agent: probe/1.0\r\n" +
		"Accept: text/css,*/*;q=0.1\r\n" +
		"Referer: https://capture.example/cp/n_" + hex + tag + "/1/s.css\r\n" +
		"Origin: https://n-" + hex + tag + ".r.probe.example \r\n\r\n"
}

func TestRedactProbeHit(t *testing.T) {
	head := probeHit()
	out, report := h1cap.DefaultPolicy.Redact([]byte(head))
	if want := strings.ReplaceAll(head, nonce[2:], strings.Repeat("x", 32)); string(out) != want {
		t.Errorf("Redact = %q, want %q", out, want)
	}
	var got []string
	for _, r := range report.Redacted {
		got = append(got, r.Field)
		if r.Length != 32 || r.Cookie != "" {
			t.Errorf("entry %+v", r)
		}
	}
	if want := []string{"request-target", "Host", "Referer", "Origin"}; !slices.Equal(got, want) || report.Omitted != (h1cap.Omitted{}) {
		t.Errorf("report: %v, omitted %+v; want %v", got, report.Omitted, want)
	}
	// A head cut off inside a nonce loses the part that was captured, wherever the cut falls.
	open := regexp.MustCompile(`n[_-][0-9a-f]`)
	for cut := range len(head) {
		if out, _ := h1cap.DefaultPolicy.Redact([]byte(head[:cut])); open.Match(out) {
			t.Fatalf("cut %d: a nonce digit survived: %q", cut, out)
		}
	}
}

// A Redacted entry keeps at most MaxCookieName bytes of a cookie name.
func TestRedactCutsLongCookieNames(t *testing.T) {
	name := strings.Repeat("k", 3*h1cap.MaxCookieName)
	out, report := h1cap.DefaultPolicy.Redact([]byte("GET / HTTP/1.1\r\nCookie: " + name + "=secret\r\n\r\n"))
	if !bytes.Contains(out, []byte(name+"=xxxxxx")) || len(report.Redacted) != 1 ||
		report.Redacted[0] != (h1cap.Redacted{Field: "Cookie", Cookie: name[:h1cap.MaxCookieName], Length: 6}) {
		t.Errorf("Redact = %q, %+v", out, report)
	}
}

func FuzzRedact(f *testing.F) {
	f.Add([]byte(headWithCredentials()))
	f.Add([]byte("GET / HTTP/1.1\r\nCookie: ;;=;a\r\nAuthorization:\r\n\r\n"))
	f.Add([]byte(probeHit()))
	f.Fuzz(func(t *testing.T, head []byte) {
		planted := append(append([]byte("GET / HTTP/1.1\r\nCookie: s="), token...), "\r\n"...)
		for _, in := range [][]byte{head, append(planted, head...)} {
			out, report := h1cap.DefaultPolicy.Redact(in)
			if len(out) != len(in) {
				t.Fatalf("length %d, want %d", len(out), len(in))
			}
			checkReport(t, report)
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
