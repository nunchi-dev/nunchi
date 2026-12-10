package replay

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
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

// recordingServer answers like a collection API in replay mode and records every request.
type recordingServer struct {
	mu       sync.Mutex
	requests []string
	headers  []http.Header
	bodies   [][]byte
	seen     map[string]bool
}

func (s *recordingServer) record(r *http.Request) []byte {
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = append(s.requests, r.Method+" "+r.URL.Path)
	s.headers = append(s.headers, r.Header.Clone())
	s.bodies = append(s.bodies, body)
	return body
}

func (s *recordingServer) handler(collect, blobs string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+collect, func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			SID       string `json:"sid"`
			PayloadID string `json:"payloadId"`
		}
		_ = json.Unmarshal(s.record(r), &payload)
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.seen[payload.SID+payload.PayloadID] {
			_, _ = w.Write([]byte(`{"status":"duplicate"}`))
			return
		}
		s.seen[payload.SID+payload.PayloadID] = true
		_, _ = w.Write([]byte(`{"status":"stored"}`))
	})
	mux.HandleFunc("PUT "+blobs+"/{sha256}", func(w http.ResponseWriter, r *http.Request) {
		s.record(r)
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"status":"stored","sha256":"` + r.PathValue("sha256") + `"}`))
	})
	return mux
}

// uploadBundle holds a full payload that uploaded two blobs, one of which never arrived (the bundle
// lacks it), and a heartbeat.
func uploadBundle(t *testing.T) (*Bundle, []byte, string, string) {
	t.Helper()
	blob := []byte{0, 1, 2, 3}
	digest, missing := digestOf(blob), digestOf([]byte("never uploaded"))
	full, heartbeat := "0192f4a1-0000-7000-8000-000000000001", "0192f4a1-0000-7000-8000-000000000002"
	upload := func(d string, n int) string {
		return `{"bytes":` + strconv.Itoa(n) + `,"encoding":"upload","mediaType":"application/octet-stream","ref":"` + d + `","sha256":"` + d + `"}`
	}
	bundle := writeBundle(t, map[string][]byte{
		"client/payloads/" + full + ".json":      []byte(`{"blobs":[` + upload(digest, 4) + `,` + upload(missing, 9) + `],"mode":"full","nonce":"n_0123456789abcdef","payloadId":"` + full + `","sid":"lab_0123456789abcdef"}`),
		"client/payloads/" + heartbeat + ".json": []byte(`{"mode":"heartbeat","nonce":"n_fedcba9876543210","payloadId":"` + heartbeat + `","sid":"lab_0123456789abcdef"}`),
		BlobsDir + digest + ".bin":               blob,
	}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{
			{PayloadID: full, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"},
			{PayloadID: heartbeat, Mode: "heartbeat", ReceivedAt: "2026-12-02T09:15:05.000Z"},
		}
		m.MissingBlobs = []contract.MissingBlob{{SHA256: missing, Bytes: 9, MediaType: "application/octet-stream", Reason: contract.MissingNotReceived}}
	})
	return bundle, blob, digest, missing
}

func TestUploadedBlobsFollowTheirPayload(t *testing.T) {
	bundle, blob, digest, missing := uploadBundle(t)
	recorder := &recordingServer{seen: map[string]bool{}}
	server := httptest.NewServer(recorder.handler("/collect", "/blobs"))
	defer server.Close()
	results, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/collect", Duplicates: true})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"POST /collect", "PUT /blobs/" + digest, "POST /collect", "POST /collect", "POST /collect"}
	if !slices.Equal(recorder.requests, want) {
		t.Fatalf("requests %v, want %v", recorder.requests, want)
	}
	put := recorder.headers[1]
	if put.Get(ReplayHeader) != "1" || put.Get(SIDHeader) != "lab_0123456789abcdef" || put.Get(NonceHeader) != "n_0123456789abcdef" {
		t.Fatalf("the upload is marked and authorised by its payload's session: %v", put)
	}
	if !bytes.Equal(recorder.bodies[1], blob) {
		t.Fatalf("uploaded %x, want %x", recorder.bodies[1], blob)
	}
	var blobs []string
	for _, result := range results {
		if !result.OK {
			t.Errorf("%+v", result)
		}
		if result.Blob != "" {
			blobs = append(blobs, result.Blob)
		}
	}
	if !slices.Equal(blobs, []string{digest, missing}) || results[2].Status != 0 || results[2].Body != "not in the bundle: never uploaded, not sent" {
		t.Fatalf("blob results %+v", results)
	}
}

func TestTheBlobEndpointIsNextToCollect(t *testing.T) {
	collect, _ := url.Parse("http://127.0.0.1:8080/api/collect?x=1")
	if endpoint, err := blobsEndpoint(collect, "", nil); err != nil || endpoint.String() != "http://127.0.0.1:8080/api/blobs" {
		t.Fatalf("derived %v, %v", endpoint, err)
	}
	other, _ := url.Parse("http://127.0.0.1:8080/ingest")
	if _, err := blobsEndpoint(other, "", nil); err == nil || !strings.Contains(err.Error(), "blobs URL") {
		t.Fatalf("underivable endpoint: %v", err)
	}
	if _, err := blobsEndpoint(other, "https://blobs.example.com/blobs", nil); err == nil {
		t.Fatal("a remote blob endpoint was accepted")
	}

	bundle, _, digest, _ := uploadBundle(t)
	recorder := &recordingServer{seen: map[string]bool{}}
	server := httptest.NewServer(recorder.handler("/ingest", "/uploads"))
	defer server.Close()
	if _, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/ingest"}); err == nil {
		t.Fatal("uploads without a blob endpoint")
	}
	if len(recorder.requests) != 0 {
		t.Fatalf("nothing is sent when the blob endpoint is unknown: %v", recorder.requests)
	}
	if _, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/ingest", BlobsURL: server.URL + "/uploads"}); err != nil {
		t.Fatal(err)
	}
	if want := []string{"POST /ingest", "PUT /uploads/" + digest, "POST /ingest"}; !slices.Equal(recorder.requests, want) {
		t.Fatalf("requests %v, want %v", recorder.requests, want)
	}
}

func TestRedirectsAreNotFollowed(t *testing.T) {
	// The approved loopback endpoint answers with redirects; whatever they point to must receive
	// nothing, not even a 307/308 replay of the payload body.
	var reached []string
	var mu sync.Mutex
	elsewhere := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		reached = append(reached, r.Method+" "+r.URL.Path)
	}))
	defer elsewhere.Close()
	redirecting := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		status := map[string]int{http.MethodPost: http.StatusTemporaryRedirect, http.MethodPut: http.StatusPermanentRedirect}[r.Method]
		if status == 0 {
			status = http.StatusFound
		}
		http.Redirect(w, r, elsewhere.URL+r.URL.Path, status)
	}))
	defer redirecting.Close()

	bundle, _, _, _ := uploadBundle(t)
	for _, client := range []*http.Client{nil, {}} {
		results, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: redirecting.URL + "/collect", Client: client})
		if err != nil {
			t.Fatal(err)
		}
		for _, result := range results {
			if result.Status == 0 {
				continue // the blob the bundle never received is not sent
			}
			if result.OK || result.Status < 300 || result.Status >= 400 || !strings.Contains(result.Body, "not followed") {
				t.Errorf("a redirect counted as delivered: %+v", result)
			}
		}
	}
	if _, err := FetchBundle(context.Background(), nil, redirecting.URL+"/admin/v1/bundles", "lab_0123456789abcdef", nil); err == nil || !strings.Contains(err.Error(), "302") {
		t.Fatalf("a redirected bundle export: %v", err)
	}
	if len(reached) != 0 {
		t.Fatalf("redirect targets received %v", reached)
	}
}

func TestSyntheticBundlesAreNeverSent(t *testing.T) {
	// ADR 0007: emulator output stays offline, even towards Nunchi's own ingest.
	synthetic := segmentsBundle(t)
	synthetic.Manifest.Origin = "synthetic"
	recorder := &recordingServer{seen: map[string]bool{}}
	server := httptest.NewServer(recorder.handler("/collect", "/blobs"))
	defer server.Close()
	for _, opts := range []IngestOptions{
		{URL: server.URL + "/collect"},
		// An explicitly allowed host (a compose service) is refused the same way, before any
		// lookup or connection.
		{URL: "http://nunchi-server:8443/collect", AllowHosts: []string{"nunchi-server"}},
	} {
		if _, err := ReplayPayloads(context.Background(), synthetic, opts); err == nil || !strings.Contains(err.Error(), "synthetic") {
			t.Fatalf("a synthetic bundle was replayed to %s: %v", opts.URL, err)
		}
	}
	if len(recorder.requests) != 0 {
		t.Fatalf("sent %v", recorder.requests)
	}
	// Reading and verifying it stays possible.
	if report := synthetic.Verify(nil); !report.OK() {
		t.Fatalf("verify: %v", report.Problems)
	}
	if _, err := StoredPayloads(synthetic); err != nil {
		t.Fatal(err)
	}
}

func TestUploadDigestsAreCheckedBeforeAnythingIsSent(t *testing.T) {
	id := "0192f4a1-0000-7000-8000-000000000001"
	bundle := writeBundle(t, map[string][]byte{
		"client/payloads/" + id + ".json": []byte(`{"blobs":[{"bytes":1,"encoding":"upload","mediaType":"application/octet-stream","ref":"../collect","sha256":"../collect"}],"mode":"full","payloadId":"` + id + `","sid":"lab_0123456789abcdef"}`),
	}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: id, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
	})
	recorder := &recordingServer{seen: map[string]bool{}}
	server := httptest.NewServer(recorder.handler("/collect", "/blobs"))
	defer server.Close()
	if _, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/collect"}); err == nil || !strings.Contains(err.Error(), "hex SHA-256") {
		t.Fatalf("a path in place of a digest: %v", err)
	}
	if len(recorder.requests) != 0 {
		t.Fatalf("sent %v", recorder.requests)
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

func TestClientBlobsAreOpaqueWhateverTheirMediaType(t *testing.T) {
	// Readers check a blob's digest and size only: a JSON blob need not parse or nest within 64.
	for _, blob := range [][]byte{[]byte("{not json"), []byte(strings.Repeat("[", MaxJSONDepth+1) + strings.Repeat("]", MaxJSONDepth+1))} {
		digest := digestOf(blob)
		path := BlobsDir + digest + ".json"
		envelope := `{"blobs":[{"bytes":` + strconv.Itoa(len(blob)) + `,"encoding":"upload","mediaType":"application/json","ref":"` + digest + `","sha256":"` + digest + `"}],"mode":"full","nonce":"n_0123456789abcdef","payloadId":"` + testPayloadID + `","sid":"lab_0123456789abcdef"}`
		bundle := writeBundle(t, map[string][]byte{PayloadsDir + testPayloadID + ".json": []byte(envelope), path: blob}, nil, func(m *contract.BundleManifest) {
			m.Segments = []contract.Segment{{PayloadID: testPayloadID, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
			for i := range m.Files {
				if m.Files[i].Path == path {
					m.Files[i].MediaType = "application/json"
				}
			}
		})
		if report := bundle.Verify(nil); len(report.Problems) > 0 {
			t.Fatalf("%.20s: %+v", blob, report.Problems)
		}
		recorder := &recordingServer{seen: map[string]bool{}}
		server := httptest.NewServer(recorder.handler("/collect", "/blobs"))
		results, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/collect"})
		server.Close()
		if err != nil {
			t.Fatal(err)
		}
		if len(recorder.bodies) != 2 || !bytes.Equal(recorder.bodies[1], blob) {
			t.Fatalf("%.20s: requests %v", blob, recorder.requests)
		}
		for _, result := range results {
			if !result.OK {
				t.Errorf("%.20s: %+v", blob, result)
			}
		}
	}
}
