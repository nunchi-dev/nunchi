package ingest

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
	"github.com/nunchi-dev/nunchi/server/internal/h2cap/h2test"
	"github.com/nunchi-dev/nunchi/server/internal/store"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap"
	"github.com/nunchi-dev/nunchi/server/internal/tlscap/tlstest"
)

// Whatever its captures hold, a session's network files stay within the bundle file limits
// (docs/specs/evidence-bundle.md, "Limits on bundle files"). Here every one of MaxSessionConns
// connections brings a ClientHello with 30,000 cipher suites and either an HTTP/2 header block
// that names a 4 KB field 60,000 times or a 32 KiB HTTP/1 head: the header lists in the
// per-connection records are cut, and the fields of the ClientHello take their digest form.
func TestNetworkFilesStayBounded(t *testing.T) {
	h := newHarness(t, nil)
	ctx := context.Background()
	sess := h.session()

	suites := make([]uint16, 30000)
	for i := range suites {
		suites[i] = uint16(i)
	}
	hello := tlstest.Hello{Version: 0x0303, CipherSuites: suites, Extensions: []tlstest.Ext{tlstest.ALPN("h2", "http/1.1")}}.Message()
	fields := []h2test.Header{{Name: ":method", Value: "GET"}, {Name: ":path", Value: "/"}}
	for range 60000 {
		fields = append(fields, h2test.Header{Name: "x-amplified", Value: strings.Repeat("v", 4000)})
	}
	preface := h2test.Preface(h2test.Settings(), h2test.Headers(1, true, nil, 16384, fields...))
	crlf := string([]byte{13, 10})
	var head strings.Builder
	head.WriteString("GET / HTTP/1.1" + crlf)
	for head.Len() < 31<<10 {
		head.WriteString("x-quoted: " + strings.Repeat(`"`, 200) + crlf)
	}
	head.WriteString(crlf)

	limit := DefaultLimits().MaxSessionConns
	var first string
	for i := range limit {
		id := store.NewID("c")
		if err := h.st.OpenConn(ctx, store.Conn{ID: id, Transport: "tcp", Listener: "tls", Local: "198.51.100.1:443", Remote: "192.0.2.10:51000", AcceptedAt: h.now}); err != nil {
			t.Fatal(err)
		}
		h.capture(id, store.CaptureTLSClientHello, hello, TLSMeta{Records: []tlscap.Record{{Version: 0x0301, Length: len(hello)}}})
		if i%2 == 0 {
			h.capture(id, store.CaptureHTTP2Preface, preface, nil)
		} else {
			h.capture(id, store.CaptureHTTP1Request, []byte(head.String()), nil)
		}
		if err := h.st.BindConn(ctx, id, sess.SID); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			first = id
		}
	}
	// A connection's budget refuses a capture past it, and its line counts the refusal.
	for range store.MaxConnCaptures {
		if _, err := h.st.AddCapture(ctx, first, store.CaptureSYN, "application/octet-stream", []byte{1}, nil); err != nil {
			if !errors.Is(err, store.ErrConnFull) {
				t.Fatal(err)
			}
			break
		}
	}
	// So does the session's budget for an observation, by kind.
	big := `{"x":"` + strings.Repeat("d", store.MaxObservationBytes) + `"}`
	if err := h.st.ObserveSession(ctx, sess.SID, store.Observation{Kind: store.ObservationDNS, Data: json.RawMessage(big)}); !errors.Is(err, store.ErrSessionFull) {
		t.Fatalf("an oversized observation: %v", err)
	}
	// An observation as deep as the store takes (store.MaxObservationDepth).
	deep := strings.Repeat(`{"a":`, store.MaxObservationDepth) + "1" + strings.Repeat("}", store.MaxObservationDepth)
	if err := h.st.ObserveSession(ctx, sess.SID, store.Observation{Kind: store.ObservationSTUN, Signal: "media.ice", Data: json.RawMessage(deep)}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.RebuildBundle(ctx, sess.SID); err != nil {
		t.Fatal(err)
	}

	digestForm := regexp.MustCompile(`^[0-9a-f]{64}$`)
	files := map[string][]byte{}
	for _, f := range h.manifest(sess.SID).Files {
		if f.MediaType != "application/json" && f.MediaType != "application/x-ndjson" {
			continue
		}
		data, err := h.st.Blobs().Get(ctx, f.SHA256)
		if err != nil {
			t.Fatal(err)
		}
		files[f.Path] = data
		if err := canonjson.Check(data); err != nil || len(data) > 64<<20 {
			t.Errorf("%s: %d bytes: %v", f.Path, len(data), err)
		}
		// Network records keep raw values within 56 levels, so documents that embed one have
		// 8 levels to spare (evidence-bundle.md, "Limits on bundle files").
		if strings.HasPrefix(f.Path, "network/") {
			if err := canonjson.CheckDepth(data, MaxPayloadDepth); err != nil {
				t.Errorf("%s: %v", f.Path, err)
			}
		}
		t.Logf("%-28s %9d bytes", f.Path, len(data))
	}
	if n := len(files["network/signals.jsonl"]); n == 0 || n > 16<<20 {
		t.Errorf("network/signals.jsonl has %d bytes", n)
	}
	digested, fits, seen := map[string]int{}, map[string]int{}, map[string]bool{}
	sc := bufio.NewScanner(bytes.NewReader(files["network/signals.jsonl"]))
	sc.Buffer(nil, 64<<20)
	for sc.Scan() {
		var rec ServerRecord
		if err := json.Unmarshal(sc.Bytes(), &rec); err != nil {
			t.Fatal(err)
		}
		seen[rec.ID] = true
		conns, _ := rec.Raw["connections"].([]any)
		for _, c := range conns {
			entry, _ := c.(map[string]any)
			canon, _ := canonjson.Marshal(entry)
			if len(canon) > MaxConnEntryBytes {
				t.Errorf("%s: an entry of %d bytes", rec.ID, len(canon))
			}
			if d, ok := entry["$digest"].(string); ok {
				if n, _ := entry["bytes"].(float64); !digestForm.MatchString(d) || n <= MaxConnEntryBytes || entry["connId"] == nil {
					t.Errorf("%s: digest form %v", rec.ID, entry)
				}
				digested[rec.ID]++
			} else {
				fits[rec.ID]++
			}
		}
	}
	// The ClientHello's lists are never cut: every entry takes its digest form, and the signal has
	// no record. The header lists are.
	if seen["net.tls.clienthello"] || fits["net.http2.frames"] != limit/2 || fits["net.http.headers"] != limit || len(digested) != 0 {
		t.Errorf("records %v, entries that fit %v, digest forms %v", seen, fits, digested)
	}
	var line ConnLine
	for _, l := range bytes.Split(bytes.TrimSpace(files["network/connections.jsonl"]), []byte{10}) {
		if err := json.Unmarshal(l, &line); err != nil {
			t.Fatal(err)
		}
		if line.ConnID == first {
			break
		}
	}
	if line.ConnID != first || line.Dropped != 1 {
		t.Errorf("the first connection's line: %+v", line)
	}
	if got := string(files[DroppedPath]); got != `{"observations":{"dns":1}}`+string([]byte{10}) {
		t.Errorf("%s = %q", DroppedPath, got)
	}

	// A digest form names the SHA-256 and size of the entry's canonical form.
	entry := map[string]any{"connId": "c_1", "pad": strings.Repeat("p", MaxConnEntryBytes)}
	canon, _ := canonjson.Marshal(entry)
	sum := sha256.Sum256(canon)
	if got := boundEntry("net.tls.clienthello", entry); got["$digest"] != hex.EncodeToString(sum[:]) || got["bytes"] != len(canon) || got["connId"] != "c_1" || len(got) != 3 {
		t.Errorf("digest form %v", got)
	}
}
