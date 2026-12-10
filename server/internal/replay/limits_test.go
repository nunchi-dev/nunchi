package replay

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
)

// maxBody is the most a decompressed request body may hold, and the most the payloads of one
// session may hold together (docs/specs/collect-payload.md, "Limits", PR #49).
const maxBody = 16 << 20

// replayOne writes a bundle that holds one payload envelope, stored as ingest stores the body
// (with a line feed), replays it and returns the body the collection API received.
func replayOne(t *testing.T, body []byte, payloadID string) []byte {
	t.Helper()
	files := map[string][]byte{PayloadsDir + payloadID + ".json": append(slices.Clone(body), '\n')}
	bundle := writeBundle(t, files, nil, func(m *contract.BundleManifest) {
		m.Segments = []contract.Segment{{PayloadID: payloadID, Mode: "full", ReceivedAt: "2026-12-03T00:00:01.000Z"}}
	})
	if report := bundle.Verify(nil); !report.OK() {
		t.Fatalf("verify: %+v", report.Problems)
	}
	recorder := &recordingServer{seen: map[string]bool{}}
	server := httptest.NewServer(recorder.handler("/collect", "/blobs"))
	defer server.Close()
	results, err := ReplayPayloads(context.Background(), bundle, IngestOptions{URL: server.URL + "/collect"})
	if err != nil {
		t.Fatal(err)
	}
	for _, result := range results {
		if !result.OK {
			t.Fatalf("%+v", result)
		}
	}
	if len(recorder.bodies) != 1 {
		t.Fatalf("requests %v", recorder.requests)
	}
	return recorder.bodies[0]
}

func TestReplayAtTheCollectLimits(t *testing.T) {
	// A session at the collect limits: one payload of 16 MiB, nearly all of it one value that
	// rules cite. The replay reads it and sends it whole, as the canonical text ingest stored.
	head := `{"mode":"full","nonce":"n_0123456789abcdef","payloadId":"` + testPayloadID +
		`","sid":"lab_0123456789abcdef","signals":[{"ctx":"window","id":"env.navigator","ok":true,"raw":{"userAgent":"`
	tail := `"},"runs":1,"v":1}]}`
	body := []byte(head + strings.Repeat("x", maxBody-len(head)-len(tail)) + tail)
	if sent := replayOne(t, body, testPayloadID); !bytes.Equal(sent, body) {
		t.Fatalf("sent %d bytes, not the %d bytes stored", len(sent), len(body))
	}
}

func TestTheCollectLimitsVectorReplaysByteForByte(t *testing.T) {
	// repro/fixtures/payload-size-16mib.json.gz is the request body gzip-compressed: canonical
	// JSON of exactly 16 MiB. Go must read it to the same canonical text the Python tools wrote.
	compressed, err := os.ReadFile(filepath.Join("..", "..", "..", "repro", "fixtures", "payload-size-16mib.json.gz"))
	if err != nil {
		t.Skipf("collect limits vector not available: %v", err)
	}
	reader, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if len(body) != maxBody {
		t.Fatalf("the body is %d bytes", len(body))
	}
	var payload map[string]any
	if err := decodeJSON(body, &payload, (*json.Decoder).UseNumber); err != nil {
		t.Fatal(err)
	}
	if again, err := canonjson.Marshal(payload); err != nil || !bytes.Equal(again, body) {
		t.Fatalf("the body is not its own canonical form here (%v)", err)
	}
	id, _ := payload["payloadId"].(string)
	if sent := replayOne(t, body, id); !bytes.Equal(sent, body) {
		t.Fatalf("sent %d bytes, not the %d bytes stored", len(sent), len(body))
	}
}

func TestReadersAcceptEveryFileWithinBothLimits(t *testing.T) {
	// PR #49: a reader refuses a file past 64 levels or 64 MiB, accepts every file within both,
	// and sets no limit of its own on elements, string length or anything else. Every bundle JSON
	// file these tools read goes through decodeJSON. This text nests exactly 64 levels, holds more
	// than 2^24 array elements and a string of over 30 MiB, and with its line feed is 64 MiB.
	const elements = 1<<24 + 1
	deep := strings.Repeat("[", MaxJSONDepth-1) + "0" + strings.Repeat("]", MaxJSONDepth-1)
	head := `{"deep":` + deep + `,"long":"`
	tail := `","many":[` + strings.Repeat("0,", elements-1) + "0]}\n"
	length := MaxJSONFileBytes - len(head) - len(tail)
	text := []byte(head + strings.Repeat("x", length) + tail)
	if len(text) != MaxJSONFileBytes || length <= 30<<20 {
		t.Fatalf("%d bytes, a string of %d", len(text), length)
	}
	var record struct {
		Deep json.RawMessage `json:"deep"`
		Long string          `json:"long"`
		Many json.RawMessage `json:"many"`
	}
	if err := decodeJSON(text, &record, (*json.Decoder).DisallowUnknownFields); err != nil {
		t.Fatal(err)
	}
	if len(record.Long) != length {
		t.Fatalf("long: %d bytes", len(record.Long))
	}
	if n := bytes.Count(record.Many, []byte(",")) + 1; n != elements {
		t.Fatalf("many: %d elements", n)
	}
	if levels := 1 + bytes.Count(record.Deep, []byte("[")); levels != MaxJSONDepth {
		t.Fatalf("deep: %d levels", levels)
	}
}
