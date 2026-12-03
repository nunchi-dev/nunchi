package ingest

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

// The 56-level case of docs/specs/evidence-bundle.md ("Test vectors"): a payload exactly 56
// levels deep whose deepest value a rule cites and an adapter copies. An analysis that embeds the
// copy at most 7 levels deeper than it sits in the payload, and a large value in the one-level
// digest form, is accepted by the derived upload, and the visitor report built from it stays
// within the 64 levels of a bundle file: it embeds the analysis documents at the depth they have
// in their own files.
func TestFiftySixLevelsReachTheReport(t *testing.T) {
	h := newHarness(t, nil)
	h.openConn(0x0a0a)
	sess := h.session()
	deep := any("deepest")
	for range MaxPayloadDepth - 3 { // the payload object, its signals and the record take three
		deep = map[string]any{"v": deep}
	}
	body := payloadWith(sess.SID, sess.Nonce, uuid(1), []map[string]any{record("env.navigator", deep)})
	if canonjson.CheckDepth(body, MaxPayloadDepth) != nil || canonjson.CheckDepth(body, MaxPayloadDepth-1) == nil {
		t.Fatal("the payload is not 56 levels deep")
	}
	if _, stored, raw := h.collect(body, nil); stored.Status != "stored" {
		t.Fatalf("payload = %s", raw)
	}

	example := exampleReport(t)
	var adapters []any
	for _, a := range example["adapters"].([]any) {
		entry := a.(map[string]any)
		if entry["layer"] == "network" {
			continue
		}
		if len(adapters) == 0 { // the adapter copies the raw value whole, and digests a large one
			entry["components"] = map[string]any{"navigator": deep, "large": map[string]any{"$digest": strings.Repeat("ab", 16), "bytes": 4096}}
		}
		adapters = append(adapters, entry)
	}
	verdicts := example["verdicts"].(map[string]any)
	evidence := verdicts["spoofing"].(map[string]any)["evidence"].([]any)[0].(map[string]any)
	evidence["params"].(map[string]any)["uaOs"] = "deepest" // the rule cites the deepest value
	parts := map[string][]byte{
		DerivedFingerprintsPath: line(t, map[string]any{
			"algorithms": map[string]any{"browserFP": "browser-fp-v1"}, "derivedVersion": 1, "layers": map[string]any{},
			"signals": map[string]any{}, "sessionId": sess.SID, "suite": "derive-v2",
		}),
		DerivedAnomaliesPath: line(t, map[string]any{
			"algorithms": map[string]any{"verdicts": "verdicts-v1"}, "derivedVersion": 1, "results": []any{},
			"sessionId": sess.SID, "suite": "derive-v2", "summary": map[string]any{}, "verdicts": verdicts,
		}),
		DerivedAdaptersPath: line(t, map[string]any{
			"adapters": adapters, "algorithms": map[string]any{}, "derivedVersion": 1, "sessionId": sess.SID, "suite": "derive-v2",
		}),
	}
	// In adapters.json the copy sits in four containers, one more than in the payload.
	if canonjson.Check(parts[DerivedAdaptersPath]) != nil || canonjson.CheckDepth(parts[DerivedAdaptersPath], MaxPayloadDepth) == nil {
		t.Fatal("adapters.json does not nest the copy 57 levels deep")
	}
	digest, _, _ := h.st.BundleOf(context.Background(), sess.SID)
	upload, ctype := multipartBody(t, parts)
	if rec := adminCall(t, h.svc.AdminHandler("", false), http.MethodPut, "/admin/v1/bundles/"+sess.SID+"/derived?basedOn="+digest, upload, ctype); rec.Code != http.StatusOK {
		t.Fatalf("analysis upload = %d %s", rec.Code, rec.Body)
	}

	report := h.report(sess.SID) // validated against the visitor report schema
	data, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	if err := canonjson.Check(data); err != nil {
		t.Errorf("the report: %v", err)
	}
	copied := at(report, "adapters")
	entries, _ := copied.([]any)
	if len(entries) == 0 {
		t.Fatal("the report has no adapters")
	}
	got, _ := canonjson.Marshal(entries[0].(map[string]any)["components"].(map[string]any)["navigator"])
	want, _ := canonjson.Marshal(deep)
	if string(got) != string(want) {
		t.Error("the report changed the copied value")
	}
	if v := at(report, "verdicts", "spoofing"); v == nil {
		t.Error("the report has no spoofing verdict")
	}
}
