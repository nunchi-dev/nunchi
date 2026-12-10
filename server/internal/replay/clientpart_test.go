package replay

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

func TestClientPartLeavesOutNetworkAndDerivedFiles(t *testing.T) {
	envelope := "client/payloads/" + testPayloadID + ".json"
	bundle := writeBundle(t, map[string][]byte{
		envelope:                 []byte(`{"payloadId":"` + testPayloadID + `"}`),
		"client/signals.jsonl":   []byte("{}\n"),
		"network/h1-request.bin": []byte("GET / HTTP/1.1\r\n"),
		"derived/network.json":   []byte("{}\n"),
	}, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: testPayloadID, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z", Attempt: 1}}
	})
	part := ClientPartOf(&bundle.Manifest)
	paths := make([]string, 0, len(part.Files))
	for p := range part.Files {
		paths = append(paths, p)
	}
	slices.Sort(paths)
	if want := []string{envelope, "client/signals.jsonl"}; !slices.Equal(paths, want) {
		t.Fatalf("client files %v, want %v", paths, want)
	}
	if signals := part.Files["client/signals.jsonl"]; signals != (ClientFile{SHA256: digestOf([]byte("{}\n")), Bytes: 3, MediaType: "application/octet-stream"}) {
		t.Fatalf("signals entry %+v", signals)
	}
	if !slices.Equal(part.Segments, bundle.Manifest.Segments) {
		t.Fatalf("segments %+v", part.Segments)
	}
}

func TestClientPartDiffNamesEveryDifference(t *testing.T) {
	file := ClientFile{SHA256: digestOf([]byte("a")), Bytes: 1, MediaType: "application/json"}
	segment := contract.Segment{PayloadID: testPayloadID, Mode: "full", ReceivedAt: "2026-12-02T09:15:00.000Z"}
	original := ClientPart{
		Files:    map[string]ClientFile{"client/a.json": file, "client/b.json": file, "client/c.json": file},
		Segments: []contract.Segment{segment, {PayloadID: "0192f4a1-7b3c-7e2d-9a10-000000000002", Mode: "heartbeat", ReceivedAt: "2026-12-02T09:15:02.000Z"}},
	}
	if diffs := original.Diff(original); len(diffs) != 0 {
		t.Fatalf("a client part differs from itself: %v", diffs)
	}
	later := segment
	later.ReceivedAt = "2026-12-02T09:16:00.000Z"
	changed := file
	changed.MediaType = "application/octet-stream"
	rebuilt := ClientPart{
		Files:    map[string]ClientFile{"client/a.json": changed, "client/c.json": file, "client/d.json": file},
		Segments: []contract.Segment{later},
	}
	diffs := original.Diff(rebuilt)
	want := []string{"client/a.json: rebuilt", "client/b.json: missing", "client/d.json: not in the original", "segments[0]: rebuilt", "segments[1] (payload 0192f4a1-7b3c-7e2d-9a10-000000000002): missing"}
	if len(diffs) != len(want) {
		t.Fatalf("differences %q, want %d", diffs, len(want))
	}
	for i := range want {
		if !strings.HasPrefix(diffs[i], want[i]) {
			t.Errorf("difference %d is %q, want %q...", i, diffs[i], want[i])
		}
	}
}

func TestReadTarManifestChecksEveryFile(t *testing.T) {
	bundle := segmentsBundle(t)
	files := readAll(t, bundle)
	manifest, err := ReadTarManifest(bytes.NewReader(archiveOf(t, bundle.Manifest, files)), "lab.tar")
	if err != nil {
		t.Fatal(err)
	}
	if diffs := ClientPartOf(&bundle.Manifest).Diff(ClientPartOf(manifest)); len(diffs) != 0 {
		t.Fatalf("the archive of a bundle differs from it: %v", diffs)
	}

	listed, err := json.Marshal(listing(t, bundle.Manifest, files))
	if err != nil {
		t.Fatal(err)
	}
	changedFiles := func(path string, data []byte) map[string][]byte {
		changed := map[string][]byte{}
		for p, d := range files {
			changed[p] = d
		}
		if data == nil {
			delete(changed, path)
		} else {
			changed[path] = data
		}
		return changed
	}
	for name, archive := range map[string][]byte{
		"does not match":         writeTar(t, listed, changedFiles("client/signals.jsonl", []byte("{}\n"))),
		"not in the archive":     writeTar(t, listed, changedFiles("client/signals.jsonl", nil)),
		"not in the manifest":    writeTar(t, listed, changedFiles("client/extra.json", []byte("{}"))),
		"no manifest.json":       writeTar(t, nil, files),
		"invalid bundle path":    writeTar(t, listed, changedFiles("client/../x", []byte("x"))),
		"unsupported bundleVers": writeTar(t, bytes.Replace(listed, []byte(`"bundleVersion":1`), []byte(`"bundleVersion":2`), 1), files),
	} {
		if _, err := ReadTarManifest(bytes.NewReader(archive), "bad.tar"); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestFetchBundleComparesTheClientPartOnly(t *testing.T) {
	bundle := segmentsBundle(t)
	files := readAll(t, bundle)
	// What a capture server rebuilds from the envelopes: the same client files and segments, its
	// own createdAt and whatever its connections and derivations add.
	served := bundle.Manifest
	served.CreatedAt = "2026-12-03T00:00:00.000Z"
	served.Server = contract.Build{Version: "nunchi-server test", BuildHash: "test"}
	rebuiltFiles := with(files, map[string][]byte{
		"network/connections.jsonl": []byte(`{"connId":"c_1"}` + "\n"),
		"derived/network.json":      []byte("{}\n"),
	})
	archives := map[string][]byte{"/admin/v1/bundles/" + bundle.Manifest.SessionID: archiveOf(t, served, rebuiltFiles)}
	var requested []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requested = append(requested, r.Method+" "+r.URL.Path)
		archive, ok := archives[r.URL.Path]
		if !ok {
			http.Error(w, `{"code":"no-bundle"}`, http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/x-tar")
		_, _ = w.Write(archive)
	}))
	defer server.Close()

	rebuilt, err := FetchBundle(context.Background(), nil, server.URL+"/admin/v1/bundles", bundle.Manifest.SessionID, nil)
	if err != nil {
		t.Fatal(err)
	}
	if diffs := ClientPartOf(&bundle.Manifest).Diff(ClientPartOf(rebuilt)); len(diffs) != 0 {
		t.Fatalf("network files, derived files and createdAt are outside the client part: %v", diffs)
	}
	if want := "GET /admin/v1/bundles/" + bundle.Manifest.SessionID; len(requested) != 1 || requested[0] != want {
		t.Fatalf("requests %v, want %s", requested, want)
	}
	if _, err := FetchBundle(context.Background(), nil, server.URL+"/admin/v1/bundles", "lab_unknown", nil); err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("unknown session: %v", err)
	}
	if _, err := FetchBundle(context.Background(), nil, "https://admin.example.com/admin/v1/bundles", "lab_x", nil); err == nil || !strings.Contains(err.Error(), "loopback") {
		t.Fatalf("remote admin API: %v", err)
	}
}

// with returns files with extra added or replaced.
func with(files, extra map[string][]byte) map[string][]byte {
	out := map[string][]byte{}
	for p, d := range files {
		out[p] = d
	}
	for p, d := range extra {
		out[p] = d
	}
	return out
}

func TestArchivedManifestsHoldUpTo64MiB(t *testing.T) {
	files := map[string][]byte{"client/signals.jsonl": []byte("{}\n")}
	bundle := writeBundle(t, files, nil, nil)
	manifest, err := json.Marshal(listing(t, bundle.Manifest, files))
	if err != nil {
		t.Fatal(err)
	}
	// Whitespace after the manifest's value is allowed, so padding makes a valid large manifest.
	padded := func(size int) []byte {
		return append(slices.Clone(manifest), bytes.Repeat([]byte(" "), size-len(manifest))...)
	}
	if _, err := ReadTarManifest(bytes.NewReader(writeTar(t, padded(20<<20), files)), "large.tar"); err != nil {
		t.Fatalf("a 20 MiB manifest: %v", err)
	}
	if _, err := ReadTarManifest(bytes.NewReader(writeTar(t, padded(MaxJSONFileBytes+1), files)), "huge.tar"); err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("a manifest of %d bytes: %v", MaxJSONFileBytes+1, err)
	}
}
