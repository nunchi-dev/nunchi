package front_test

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/h2cap"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
)

// The session token lives only in the nunchi_sid cookie: a later connection whose first request
// carries the cookie leaves it in no capture, no bundle file and no GET /conn answer, over HTTP/2
// and HTTP/1.1. Its name, position and length stay, and the captures say what was replaced.
func TestSessionTokenStaysInTheCookie(t *testing.T) {
	for _, h2 := range []bool{true, false} {
		name := map[bool]string{true: "h2", false: "http1"}[h2]
		t.Run(name, func(t *testing.T) {
			e := start(t)
			jar, _ := cookiejar.New(nil)
			newClient := func() (*http.Client, *http.Transport) {
				tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, ServerName: "lab.example"}, ForceAttemptHTTP2: h2}
				if !h2 {
					tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
				}
				return &http.Client{Transport: tr, Jar: jar, Timeout: 10 * time.Second}, tr
			}
			post := func(c *http.Client) ingest.SessionResponse {
				t.Helper()
				resp, err := c.Post("https://"+e.addr+"/session", "application/json", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				var s ingest.SessionResponse
				if err := json.NewDecoder(resp.Body).Decode(&s); err != nil {
					t.Fatal(err)
				}
				return s
			}

			c1, tr1 := newClient()
			first := post(c1)
			tr1.CloseIdleConnections() // a reload or an idle timeout: the next request opens a connection
			var token string
			for _, ck := range jar.Cookies(mustURL(t, "https://"+e.addr+"/")) {
				if ck.Name == "nunchi_sid" {
					token = ck.Value
				}
			}
			if token == "" {
				t.Fatal("no session cookie")
			}

			c2, tr2 := newClient()
			defer tr2.CloseIdleConnections()
			second := post(c2) // first request of the new connection, with the cookie
			if second.SID != first.SID {
				t.Fatalf("the cookie did not resume the session")
			}
			resp, err := c2.Get("https://" + e.addr + "/conn")
			if err != nil {
				t.Fatal(err)
			}
			body, _ := io.ReadAll(resp.Body)
			resp.Body.Close()
			if bytes.Contains(body, []byte(token)) || !strings.Contains(string(body), "nunchi_sid=") {
				t.Errorf("GET /conn = %s", body)
			}

			ctx := context.Background()
			if _, err := e.svc.RebuildBundle(ctx, first.SID); err != nil {
				t.Fatal(err)
			}
			m, ok, err := e.svc.Manifest(ctx, first.SID)
			if err != nil || !ok {
				t.Fatalf("manifest: %v %v", ok, err)
			}
			redacted := false
			for _, f := range m.Files {
				data, err := e.st.Blobs().Get(ctx, f.SHA256)
				if err != nil {
					t.Fatal(err)
				}
				if bytes.Contains(data, []byte(token)) || bytes.Contains(data, []byte(token[2:20])) {
					t.Errorf("%s holds the session token", f.Path)
				}
				if strings.HasSuffix(f.Path, ".bin") && strings.Contains(f.Path, "h2-preface") {
					p, err := h2cap.ParsePreface(data)
					if err != nil {
						t.Fatal(err)
					}
					for _, fl := range p.Headers.Fields {
						if strings.Contains(fl.Value, token[2:]) {
							t.Errorf("%s decodes to the token", f.Path)
						}
					}
				}
				if f.Path == "network/connections.jsonl" && strings.Contains(string(data), `"redacted":[{"cookie":"nunchi_sid","field":`) {
					redacted = true
				}
			}
			if !redacted {
				t.Errorf("no capture records what it replaced")
			}
		})
	}
}

func mustURL(t *testing.T, s string) *url.URL {
	t.Helper()
	u, err := url.Parse(s)
	if err != nil {
		t.Fatal(err)
	}
	return u
}
