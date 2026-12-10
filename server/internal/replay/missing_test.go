package replay

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// missingBundle is uploadBundle with a missingBlobs entry for the upload the bundle lacks.
func missingBundle(t *testing.T, reason string) (*Bundle, string) {
	t.Helper()
	return missingBundleOf(t, reason, 12)
}

// missingBundleOf is missingBundle whose missingBlobs entry gives the upload this size.
func missingBundleOf(t *testing.T, reason string, size int64) (*Bundle, string) {
	t.Helper()
	blob := []byte{0, 1, 2, 3}
	digest, missing := digestOf(blob), digestOf([]byte("never stored"))
	full := "0192f4a1-0000-7000-8000-000000000001"
	upload := func(d string, n int) string {
		return `{"bytes":` + strconv.Itoa(n) + `,"encoding":"upload","mediaType":"application/octet-stream","ref":"` + d + `","sha256":"` + d + `"}`
	}
	bundle := writeBundle(t, map[string][]byte{
		"client/payloads/" + full + ".json": []byte(`{"blobs":[` + upload(digest, 4) + `,` + upload(missing, 12) + `],"mode":"full","nonce":"n_0123456789abcdef","payloadId":"` + full + `","sid":"lab_0123456789abcdef"}`),
		BlobsDir + digest + ".bin":          blob,
	}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: full, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}}
		m.MissingBlobs = []contract.MissingBlob{{SHA256: missing, Bytes: size, MediaType: "application/octet-stream", Reason: reason}}
	})
	return bundle, missing
}

// blobServer answers payloads as stored and blob uploads with refuse for the refused digest,
// 201 for any other, recording the size of each upload.
func blobServer(refused string, refuse int) (*httptest.Server, func() map[string][]int) {
	var mu sync.Mutex
	sizes := map[string][]int{}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /collect", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"status":"stored"}`))
	})
	mux.HandleFunc("PUT /blobs/{sha256}", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		sizes[r.PathValue("sha256")] = append(sizes[r.PathValue("sha256")], len(body))
		mu.Unlock()
		if r.PathValue("sha256") == refused {
			w.WriteHeader(refuse)
			_, _ = w.Write([]byte(`{"error":"size-mismatch"}`))
			return
		}
		w.WriteHeader(http.StatusCreated)
	})
	server := httptest.NewServer(mux)
	return server, func() map[string][]int {
		mu.Lock()
		defer mu.Unlock()
		return sizes
	}
}

func TestReplaySendsARefusedUploadForARejectedBlob(t *testing.T) {
	// nunchi-dev/nunchi#45 and #46: for a missingBlobs entry rejected, the harness sends an upload
	// the server refuses, a byte longer than declared, so that the rebuilt bundle lists the blob as
	// rejected too. A not-received one is not sent.
	bundle, missing := missingBundle(t, contract.MissingRejected)
	server, sizes := blobServer(missing, http.StatusBadRequest)
	results, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/collect"})
	server.Close()
	if err != nil {
		t.Fatal(err)
	}
	if got := sizes()[missing]; !slices.Equal(got, []int{13}) {
		t.Fatalf("uploads of the rejected blob: %v", got)
	}
	for _, result := range results {
		if !result.OK {
			t.Errorf("%+v", result)
		}
	}
	// A server that takes the refused upload does not rebuild the bundle: the replay fails.
	server, _ = blobServer(missing, http.StatusCreated)
	results, err = ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/collect"})
	server.Close()
	if err != nil {
		t.Fatal(err)
	}
	if i := slices.IndexFunc(results, func(r IngestResult) bool { return r.Blob == missing }); i < 0 || results[i].OK {
		t.Fatalf("an accepted upload of a rejected blob passed: %+v", results)
	}
	notReceived, missing := missingBundle(t, contract.MissingNotReceived)
	server, sizes = blobServer(missing, http.StatusBadRequest)
	results, err = ReplayPayloads(context.Background(), notReceived, IngestOptions{URL: server.URL + "/collect"})
	server.Close()
	if err != nil || len(sizes()[missing]) != 0 {
		t.Fatalf("a not-received blob was sent: %v %v", sizes(), err)
	}
	if i := slices.IndexFunc(results, func(r IngestResult) bool { return r.Blob == missing }); i < 0 || !results[i].OK || results[i].Body != "not in the bundle: never uploaded, not sent" {
		t.Fatalf("%+v", results)
	}
}

func TestARefusedUploadIsNeverPastTheBlobLimit(t *testing.T) {
	// repro-replay-sim-net-r7-1: the size of a refused upload comes from the manifest, so any
	// 64-bit number of bytes must give one that is sent, and refused for its length.
	for bytes, want := range map[int64]int{
		math.MaxInt64:    MaxBlobBytes + 1,
		MaxBlobBytes + 1: MaxBlobBytes + 1,
		MaxBlobBytes:     MaxBlobBytes + 1,
		0:                1,
	} {
		bundle, missing := missingBundleOf(t, contract.MissingRejected, bytes)
		server, sizes := blobServer(missing, http.StatusRequestEntityTooLarge)
		results, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/collect"})
		server.Close()
		if err != nil {
			t.Fatalf("%d bytes: %v", bytes, err)
		}
		if got := sizes()[missing]; !slices.Equal(got, []int{want}) {
			t.Errorf("%d bytes: uploads of %v bytes, want %d", bytes, got, want)
		}
		if slices.ContainsFunc(results, func(r IngestResult) bool { return !r.OK }) {
			t.Errorf("%d bytes: %+v", bytes, results)
		}
	}
}

func TestAManifestHoldsNoNegativeNumber(t *testing.T) {
	// Each number of a manifest is a version, a count or a size, and the schema has no negative one.
	for path, text := range map[string]string{
		"manifest.bundleVersion":         `{"bundleVersion":-1}`,
		"manifest.collectors[0].version": `{"collectors":[{"id":"x","version":-1}]}`,
		"manifest.segments[0].attempt":   `{"segments":[{"attempt":-1}]}`,
		"manifest.files[0].bytes":        `{"files":[{"bytes":-9223372036854775808}]}`,
		"manifest.files[0].occurrences":  `{"files":[{"occurrences":-2}]}`,
		"manifest.missingBlobs[0].bytes": `{"missingBlobs":[{"bytes":-1}]}`,
	} {
		for _, sign := range []string{"-", ""} {
			var fields map[string]any
			if err := decodeJSON([]byte(strings.Replace(text, "-", sign, 1)), &fields, (*json.Decoder).UseNumber); err != nil {
				t.Fatal(err)
			}
			err := checkMembersOf(fields, reflect.TypeFor[contract.BundleManifest](), "manifest")
			if negative := err != nil && err.Error() == path+" is negative"; negative != (sign == "-") {
				t.Errorf("%s with sign %q: %v", path, sign, err)
			}
		}
	}
}

func TestVerifyReportsABlobTheBundleDoesNotAccountFor(t *testing.T) {
	// nunchi-dev/nunchi#46: the capture server lists every declared upload it lacks, so a bundle
	// that says nothing of one was altered or written wrongly. Nothing of it is replayed.
	bundle, missing := missingBundle(t, contract.MissingNotReceived)
	if report := bundle.Verify(nil); !report.OK() {
		t.Fatalf("%v", report.Problems)
	}
	files := map[string][]byte{}
	for _, p := range bundle.Paths() {
		data, err := bundle.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		files[p] = data
	}
	silent := writeBundle(t, files, nil, func(m *contract.BundleManifest) { m.Segments = bundle.Manifest.Segments })
	envelope := PayloadsDir + bundle.Manifest.Segments[0].PayloadID + ".json"
	want := "missing-blob: " + envelope + ": declares blob " + missing + ", neither a file nor in missingBlobs"
	if problems := silent.Verify(nil).Problems; len(problems) != 1 || problems[0].String() != want {
		t.Errorf("%v, want %s", problems, want)
	}
	server, sizes := blobServer("", 0)
	defer server.Close()
	_, err := ReplayPayloads(context.Background(), silent, IngestOptions{URL: server.URL + "/collect"})
	if err == nil || !strings.Contains(err.Error(), "blob "+missing+" is neither a file nor in missingBlobs") || len(sizes()) != 0 {
		t.Errorf("replayed with %v: %v", sizes(), err)
	}

	// An envelope that cannot be read would hide such a blob.
	files[envelope] = []byte(`{"blobs":[],"blobs":[]}`)
	unreadable := writeBundle(t, files, nil, func(m *contract.BundleManifest) { m.Segments = bundle.Manifest.Segments })
	if problems := unreadable.Verify(nil).Problems; len(problems) != 1 || problems[0].Kind != "bad-payload" || problems[0].Path != envelope {
		t.Errorf("%v", problems)
	}
}

func TestClientPartComparesMissingBlobs(t *testing.T) {
	digest := strings.Repeat("ab", 32)
	original := contract.BundleManifest{MissingBlobs: []contract.MissingBlob{{SHA256: digest, Bytes: 4, MediaType: "image/png", Reason: contract.MissingRejected}}}
	part := ClientPartOf(&original)
	if diffs := part.Diff(ClientPartOf(&original)); len(diffs) != 0 {
		t.Fatalf("%v", diffs)
	}
	changed := original
	changed.MissingBlobs = []contract.MissingBlob{original.MissingBlobs[0]}
	changed.MissingBlobs[0].Reason = contract.MissingNotReceived
	none := contract.BundleManifest{}
	for rebuilt, want := range map[*contract.BundleManifest]string{
		&changed: "missingBlobs " + digest + ": rebuilt not-received (4 bytes, image/png), original rejected (4 bytes, image/png)",
		&none:    "missingBlobs " + digest + ": missing from the rebuilt bundle",
	} {
		if diffs := part.Diff(ClientPartOf(rebuilt)); !slices.Equal(diffs, []string{want}) {
			t.Errorf("%v", diffs)
		}
	}
	if diffs := ClientPartOf(&none).Diff(part); !slices.Equal(diffs, []string{"missingBlobs " + digest + ": not in the original bundle"}) {
		t.Errorf("%v", diffs)
	}
}

func TestRequiredMembersAreTheSchemas(t *testing.T) {
	// requiredMembers must not drift from schemas/evidence-bundle.schema.json; MissingBlob's are
	// nunchi-dev/nunchi#46's until it merges.
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "schemas", "evidence-bundle.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Required   []string `json:"required"`
		Properties map[string]struct {
			Required []string `json:"required"`
			Items    struct {
				Required []string `json:"required"`
			} `json:"items"`
		} `json:"properties"`
		Defs map[string]struct {
			Required []string `json:"required"`
		} `json:"$defs"`
	}
	if err := json.Unmarshal(data, &schema); err != nil {
		t.Fatal(err)
	}
	missing := schema.Properties["missingBlobs"].Items.Required
	if missing == nil {
		missing = []string{"sha256", "bytes", "mediaType", "reason"} // nunchi-dev/nunchi#46
	}
	for typ, want := range map[reflect.Type][]string{
		reflect.TypeFor[contract.BundleManifest](): schema.Required,
		reflect.TypeFor[contract.Build]():          schema.Defs["build"].Required,
		reflect.TypeFor[contract.CollectorRef]():   schema.Properties["collectors"].Items.Required,
		reflect.TypeFor[contract.Segment]():        schema.Properties["segments"].Items.Required,
		reflect.TypeFor[contract.FileEntry]():      schema.Properties["files"].Items.Required,
		reflect.TypeFor[contract.MissingBlob]():    missing,
		reflect.TypeFor[contract.Signature]():      schema.Properties["signature"].Required,
	} {
		if got := slices.Sorted(slices.Values(requiredMembers[typ])); !slices.Equal(got, slices.Sorted(slices.Values(want))) || len(want) == 0 {
			t.Errorf("%s: %v, schema %v", typ.Name(), got, want)
		}
	}
}

func TestReadFileReadsTheListedSizeOnly(t *testing.T) {
	// repro-core-r6-4, in Go too: ReadFile reads no more than the listed size and one byte, and a
	// client blob within MaxBlobBytes.
	digest := digestOf([]byte("blob"))
	path := BlobsDir + digest + ".bin"
	files := map[string][]byte{"client/signals.jsonl": []byte("{}\n"), path: []byte("blob")}
	bundle := writeBundle(t, files, nil, nil)
	if data, err := bundle.ReadFile(path); err != nil || string(data) != "blob" {
		t.Fatalf("%q %v", data, err)
	}
	if err := os.WriteFile(filepath.Join(bundle.Root, filepath.FromSlash(path)), []byte("blob and more"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := bundle.ReadFile(path); err == nil || !strings.Contains(err.Error(), "13 bytes, manifest 4") {
		t.Fatalf("a longer file: %v", err)
	}
	large := writeBundle(t, files, nil, func(m *contract.BundleManifest) {
		for i := range m.Files {
			if m.Files[i].Path == path {
				m.Files[i].Bytes = MaxBlobBytes + 1
			}
		}
	})
	if _, err := large.ReadFile(path); err == nil || !strings.Contains(err.Error(), "more than the 16777216 a client blob may hold") {
		t.Fatalf("a blob listed past the limit: %v", err)
	}
}

func TestEveryListedFileIsReadUpToALimit(t *testing.T) {
	// repro-core-r7-1, in Go too: the role is the bundle's own word, so a client blob is told by its
	// path as well, and a file that is none has a limit too.
	blob, signals := BlobsDir+digestOf([]byte("blob"))+".bin", "client/signals.jsonl"
	for _, c := range []struct {
		path, role string
		bytes      int64
		want       string
	}{
		{blob, "client-raw", MaxBlobBytes + 1, "more than the 16777216 a client blob may hold"},
		{blob, "network-raw", MaxBlobBytes + 1, "more than the 16777216 a client blob may hold"},
		{signals, "client-blob", MaxBlobBytes + 1, "more than the 16777216 a client blob may hold"},
		{signals, "client-raw", MaxJSONFileBytes + 1, "more than the 67108864 a file of a bundle may hold"},
		// Within its limit, the file is opened, and its size differs from the listed one.
		{blob, "client-raw", MaxBlobBytes, "4 bytes, manifest 16777216"},
		{signals, "client-raw", MaxJSONFileBytes, "3 bytes, manifest 67108864"},
	} {
		files := map[string][]byte{signals: []byte("{}" + string(rune(10))), blob: []byte("blob")}
		bundle := writeBundle(t, files, nil, func(m *contract.BundleManifest) {
			for i := range m.Files {
				if m.Files[i].Path == c.path {
					m.Files[i].Role, m.Files[i].Bytes = c.role, c.bytes
				}
			}
		})
		if _, err := bundle.ReadFile(c.path); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s as %s, %d bytes: %v", c.path, c.role, c.bytes, err)
		}
	}
}

func TestABlobIsFoundByItsDigest(t *testing.T) {
	digest, other := digestOf([]byte("blob")), digestOf([]byte("other"))
	bundle := writeBundle(t, map[string][]byte{
		BlobsDir + digest + ".png": []byte("blob"),
		BlobsDir + digest + ".bin": []byte("blob"),
		BlobsDir + "noextension":   []byte("x"),
		// repro-replay-sim-net-r8-1: a file is the blob it is named after only with its content.
		BlobsDir + other + ".png": []byte("something else"),
	}, nil, nil)
	if path, ok := blobFile(bundle, digest); !ok || path != BlobsDir+digest+".bin" {
		t.Errorf("%q %v, want the first in byte-wise order", path, ok)
	}
	for _, absent := range []string{other, "", "noextension"} {
		if path, ok := blobFile(bundle, absent); ok {
			t.Errorf("%q: found %q", absent, path)
		}
	}
	want := []string{"bad-blob-name " + BlobsDir + other + ".png", "bad-blob-name " + BlobsDir + "noextension"}
	if got := problemsOf(bundle.Verify(nil)); !slices.Equal(got, want) {
		t.Errorf("problems %v, want %v", got, want)
	}
}
