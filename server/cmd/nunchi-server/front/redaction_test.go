package front_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/h1cap"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
)

// A request head with more cookies than a capture's meta lists: the bundle's connection index
// names the first h1cap.MaxRedacted replaced values and counts the others in redactedOmitted,
// over HTTP/2 and HTTP/1.1 (review finding server-tls-http-r2-1).
func TestCaptureMetaCountsWhatItDoesNotList(t *testing.T) {
	const extra = 36
	pairs := make([]string, h1cap.MaxRedacted+extra)
	for i := range pairs {
		pairs[i] = fmt.Sprintf("c%03d=v%03d", i, i)
	}
	for _, h2 := range []bool{true, false} {
		name := map[bool]string{true: "h2", false: "http1"}[h2]
		t.Run(name, func(t *testing.T) {
			e := start(t)
			tr := &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true, ServerName: "lab.example"}, ForceAttemptHTTP2: h2}
			if !h2 {
				tr.TLSClientConfig.NextProtos = []string{"http/1.1"}
			}
			defer tr.CloseIdleConnections()
			req, err := http.NewRequest(http.MethodPost, "https://"+e.addr+"/session", nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Cookie", strings.Join(pairs, "; "))
			resp, err := (&http.Client{Transport: tr, Timeout: 10 * time.Second}).Do(req)
			if err != nil {
				t.Fatal(err)
			}
			var s ingest.SessionResponse
			err = json.NewDecoder(resp.Body).Decode(&s)
			resp.Body.Close()
			if err != nil || s.SID == "" {
				t.Fatalf("POST /session: %v", err)
			}

			ctx := context.Background()
			if _, err := e.svc.RebuildBundle(ctx, s.SID); err != nil {
				t.Fatal(err)
			}
			m, ok, err := e.svc.Manifest(ctx, s.SID)
			if err != nil || !ok {
				t.Fatalf("manifest: %v %v", ok, err)
			}
			var index []byte
			for _, f := range m.Files {
				if f.Path == "network/connections.jsonl" {
					if index, err = e.st.Blobs().Get(ctx, f.SHA256); err != nil {
						t.Fatal(err)
					}
				}
			}
			found := false
			lines := bufio.NewScanner(bytes.NewReader(index))
			for lines.Scan() {
				var conn struct {
					Captures []struct {
						Kind string `json:"kind"`
						Meta struct {
							Redacted []h1cap.Redacted `json:"redacted"`
							Omitted  *h1cap.Omitted   `json:"redactedOmitted"`
						} `json:"meta"`
					} `json:"captures"`
				}
				if err := json.Unmarshal(lines.Bytes(), &conn); err != nil {
					t.Fatal(err)
				}
				for _, c := range conn.Captures {
					r := c.Meta.Redacted
					if len(r) == 0 {
						continue
					}
					found = true
					// The field is the header name as sent: "Cookie" over HTTP/1.1, "cookie" over HTTP/2.
					if len(r) != h1cap.MaxRedacted || !strings.EqualFold(r[0].Field, "cookie") || r[0].Cookie != "c000" || r[0].Length != 4 {
						t.Errorf("%s lists %d values, the first %+v", c.Kind, len(r), r[0])
					}
					if o := c.Meta.Omitted; o == nil || *o != (h1cap.Omitted{Values: extra, Length: 4 * extra}) {
						t.Errorf("%s counts %+v past the list, want %d values", c.Kind, o, extra)
					}
				}
			}
			if !found {
				t.Errorf("no capture records what it replaced: %s", index)
			}
		})
	}
}
