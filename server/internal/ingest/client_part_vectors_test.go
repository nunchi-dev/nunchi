package ingest

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// TestClientPartVectors replays the sessions of repro/fixtures/client-part.vectors.json, which the
// assembler in repro/python runs as well: both must make the same client part of them.
func TestClientPartVectors(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "repro", "fixtures", "client-part.vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Cases []struct {
			Name     string `json:"name"`
			Payloads []struct {
				ReceivedAt string          `json:"receivedAt"`
				Payload    json.RawMessage `json:"payload"`
			} `json:"payloads"`
			Files        []contract.FileEntry   `json:"files"`
			Segments     []contract.Segment     `json:"segments"`
			MissingBlobs []contract.MissingBlob `json:"missingBlobs"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors.Cases) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range vectors.Cases {
		t.Run(c.Name, func(t *testing.T) {
			h := newHarness(t, func(c *Config) { c.ReplayMode = true })
			var sid string
			for _, p := range c.Payloads {
				var id struct {
					SID string `json:"sid"`
				}
				if err := json.Unmarshal(p.Payload, &id); err != nil {
					t.Fatal(err)
				}
				sid = id.SID
				req := httptest.NewRequest(http.MethodPost, "/collect", bytes.NewReader(p.Payload))
				req.RemoteAddr, req.Host = "127.0.0.1:40000", "127.0.0.1:18080"
				req.Header.Set(ReplayHeader, "1")
				req.Header.Set(ReceivedAtHeader, p.ReceivedAt)
				rec := httptest.NewRecorder()
				h.mux.ServeHTTP(rec, req)
				if rec.Code != http.StatusOK {
					t.Fatalf("POST /collect = %d %s", rec.Code, rec.Body)
				}
			}
			m := h.manifest(sid)
			var files []contract.FileEntry
			for _, f := range m.Files {
				if strings.HasPrefix(f.Path, "client/") {
					f.Occurrences = 0
					files = append(files, f)
				}
			}
			if !reflect.DeepEqual(files, c.Files) {
				t.Errorf("client files:\n%+v\nwant\n%+v", files, c.Files)
			}
			if !reflect.DeepEqual(m.Segments, c.Segments) {
				t.Errorf("segments:\n%+v\nwant\n%+v", m.Segments, c.Segments)
			}
			if len(m.MissingBlobs)+len(c.MissingBlobs) > 0 && !reflect.DeepEqual(m.MissingBlobs, c.MissingBlobs) {
				t.Errorf("missingBlobs:\n%+v\nwant\n%+v", m.MissingBlobs, c.MissingBlobs)
			}
		})
	}
}
