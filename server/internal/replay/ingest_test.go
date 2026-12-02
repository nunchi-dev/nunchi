package replay

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// fakeIngest stores each (sid, payloadId) once and answers repeats with a duplicate status, as
// docs/specs/dedup.md (layer 3) requires of the real ingest.
type fakeIngest struct {
	mu       sync.Mutex
	seen     map[string]bool
	received []map[string]any
	headers  []http.Header
}

func (f *fakeIngest) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	key := payload["sid"].(string) + "/" + payload["payloadId"].(string)
	f.headers = append(f.headers, r.Header.Clone())
	if f.seen[key] {
		_, _ = w.Write([]byte(`{"status":"duplicate"}`))
		return
	}
	f.seen[key] = true
	f.received = append(f.received, payload)
	w.WriteHeader(http.StatusAccepted)
	_, _ = w.Write([]byte(`{"status":"stored"}`))
}

func TestReplayPayloadsResendsEverySegmentInOrder(t *testing.T) {
	bundle, err := OpenBundle(labFixture(t))
	if err != nil {
		t.Fatal(err)
	}
	ingest := &fakeIngest{seen: map[string]bool{}}
	server := httptest.NewServer(ingest)
	defer server.Close()
	results, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/collect", Duplicates: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(results) != 6 {
		t.Fatalf("%d sends, want 3 segments x 2", len(results))
	}
	for _, result := range results {
		if !result.OK {
			t.Errorf("%+v", result)
		}
	}
	var modes []string
	for i, payload := range ingest.received {
		modes = append(modes, payload["mode"].(string))
		if payload["payloadId"] != bundle.Manifest.Segments[i].PayloadID {
			t.Errorf("payload %d out of segment order", i)
		}
	}
	if strings.Join(modes, ",") != "full,delta,heartbeat" {
		t.Fatalf("modes %v", modes)
	}
	if ingest.headers[0].Get(ReplayHeader) != "1" {
		t.Fatal("replayed requests are marked")
	}
	if got := ingest.headers[2].Get(ReceivedAtHeader); got != bundle.Manifest.Segments[1].ReceivedAt {
		t.Fatalf("second segment sent with receivedAt %q", got)
	}
}

func TestDuplicatesMustBeRecognised(t *testing.T) {
	bundle, err := OpenBundle(labFixture(t))
	if err != nil {
		t.Fatal(err)
	}
	naive := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"status":"stored"}`)) // stores every send: no idempotency
	}))
	defer naive.Close()
	results, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: naive.URL, Duplicates: true})
	if err != nil {
		t.Fatal(err)
	}
	if results[1].OK || !results[1].Duplicate {
		t.Fatalf("a second store of the same payloadId must fail: %+v", results[1])
	}
}

func TestReplayTargetsAreLocalOnly(t *testing.T) {
	for _, target := range []string{"http://127.0.0.1:8443/collect", "https://localhost/collect", "http://[::1]:80/c"} {
		if _, err := CheckTarget(target, nil); err != nil {
			t.Errorf("%s refused: %v", target, err)
		}
	}
	for _, target := range []string{"https://collect.example.com/", "http://10.0.0.5/collect", "ftp://127.0.0.1/"} {
		if _, err := CheckTarget(target, nil); err == nil {
			t.Errorf("%s accepted", target)
		}
	}
	if _, err := CheckTarget("http://nunchi-server:8443/collect", []string{"nunchi-server"}); err != nil {
		t.Errorf("allowed compose host refused: %v", err)
	}
}

func TestStoredPayloadsRestoreInlineBlobs(t *testing.T) {
	blob := []byte{0, 1, 2, 3}
	digest := digestOf(blob)
	payload := `{"blobs":[{"bytes":4,"encoding":"base64","mediaType":"application/octet-stream","ref":"b0","sha256":"` + digest + `"}],"mode":"full","payloadId":"0192f4a1-0000-7000-8000-000000000001","sid":"lab_0123456789abcdef"}`
	bundle := writeBundle(t, map[string][]byte{
		"client/payloads/0192f4a1-0000-7000-8000-000000000001.json": []byte(payload),
		"client/blobs/" + digest + ".bin":                           blob,
	}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: "0192f4a1-0000-7000-8000-000000000001", Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
	})
	payloads, err := StoredPayloads(bundle)
	if err != nil {
		t.Fatal(err)
	}
	data := payloads[0]["blobs"].([]any)[0].(map[string]any)["data"]
	if data != base64.StdEncoding.EncodeToString(blob) {
		t.Fatalf("blob data %v", data)
	}
	withoutPayloads := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: "0192f4a1-0000-7000-8000-000000000002", Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
	})
	if _, err := StoredPayloads(withoutPayloads); err == nil || !strings.Contains(err.Error(), "payload envelopes") {
		t.Fatalf("missing envelopes: %v", err)
	}
}
