package contract

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSignalsCoverCatalog(t *testing.T) {
	if got, want := len(Signals), 80; got != want {
		t.Fatalf("len(Signals) = %d, want %d", got, want)
	}
	seen := make(map[string]bool, len(Signals))
	for _, s := range Signals {
		if seen[s.ID] {
			t.Errorf("duplicate signal id %q", s.ID)
		}
		seen[s.ID] = true
		if len(s.Contexts) == 0 {
			t.Errorf("%s: no execution contexts", s.ID)
		}
	}
}

func TestCollectPayloadRoundTrip(t *testing.T) {
	stable := true
	var result SignalResult
	result.ID = "env.navigator"
	result.V = 1
	result.Ctx = "window"
	result.OK = true
	result.Ms = 0.8
	result.Raw = json.RawMessage(`{"platform":"Linux x86_64"}`)
	result.Runs = 2
	result.StableAcrossRuns = &stable

	var in CollectPayload
	in.PayloadVersion = 1
	in.SID = "s_8f2c41d0a7e94b1c"
	in.Nonce = "n_3b7e19c25d4f8a60"
	in.SDK = Build{Version: "0.0.0", BuildHash: "dev"}
	in.RegistryVersion = RegistryVersion
	in.StartedAt = "2026-12-02T09:15:00.000Z"
	in.Signals = []SignalResult{result}

	encoded, err := json.Marshal(in)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var out CollectPayload
	if err := json.Unmarshal(encoded, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if out.SID != in.SID || len(out.Signals) != 1 {
		t.Fatalf("round trip lost data: %s", encoded)
	}
	got := out.Signals[0]
	if string(got.Raw) != `{"platform":"Linux x86_64"}` {
		t.Errorf("raw = %s, want the exact raw JSON", got.Raw)
	}
	if got.Err != nil {
		t.Errorf("err = %+v, want nil", got.Err)
	}
	if got.StableAcrossRuns == nil || !*got.StableAcrossRuns {
		t.Errorf("stableAcrossRuns lost in round trip")
	}
}

// decodeExample decodes a schema example and fails on fields the Go types do not know, so the
// structs cannot silently drift from schemas/*.schema.json.
func decodeExample(t *testing.T, name string, v any) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "schemas", "examples", name))
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		t.Fatalf("decode %s: %v", name, err)
	}
}

func TestSchemaExamplesDecodeStrictly(t *testing.T) {
	var payload CollectPayload
	decodeExample(t, "collect-payload.example.json", &payload)
	if payload.PayloadID == "" || payload.Mode == "" || len(payload.EnvDigest) != 64 {
		t.Errorf("payload example lacks dedup fields: id=%q mode=%q", payload.PayloadID, payload.Mode)
	}

	var manifest BundleManifest
	decodeExample(t, "evidence-bundle.manifest.example.json", &manifest)
	if len(manifest.Segments) == 0 || manifest.Segments[0].PayloadID != payload.PayloadID {
		t.Errorf("manifest segments do not reference the payload example: %+v", manifest.Segments)
	}

	var request PlanRequest
	decodeExample(t, "plan-request.example.json", &request)
	if request.EnvDigest != payload.EnvDigest {
		t.Errorf("plan request envDigest %q differs from the payload's %q", request.EnvDigest, payload.EnvDigest)
	}
	if len(request.Env.Screen) != 3 {
		t.Errorf("env.screen = %v, want [width, height, colorDepth]", request.Env.Screen)
	}

	var plan CollectionPlan
	decodeExample(t, "collection-plan.example.json", &plan)
	if plan.PlanID != payload.PlanID || len(plan.Collect) == 0 {
		t.Errorf("plan example does not match the payload example: %+v", plan)
	}
	if plan.Probes == nil || len(plan.Probes.ICEServers) != 2 || plan.Probes.ResolverProbeURL == "" {
		t.Fatalf("plan example lacks probe parameters: %+v", plan.Probes)
	}
	// TURN REST API credentials name the page nonce of the plan request.
	if turn := plan.Probes.ICEServers[1]; !strings.HasSuffix(turn.Username, ":"+request.Nonce) || turn.Credential == "" {
		t.Errorf("TURN server %+v does not carry the request nonce %q", turn, request.Nonce)
	}

	var workerSkip *Skipped
	for i := range payload.Skipped {
		if payload.Skipped[i].Ctx != "" {
			workerSkip = &payload.Skipped[i]
		}
	}
	if workerSkip == nil || workerSkip.Ctx != "worker" {
		t.Errorf("payload example lacks a skip outside the window: %+v", payload.Skipped)
	}
}

func TestCollectAnswerOmitsUnsetFields(t *testing.T) {
	duplicate, err := json.Marshal(CollectAnswer{Status: "duplicate", PayloadID: "0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if want := `{"status":"duplicate","payloadId":"0192f4a1-7b3c-7e2d-9a10-5c6d7e8f9a0b"}`; string(duplicate) != want {
		t.Errorf("duplicate answer = %s, want %s", duplicate, want)
	}
	stored, err := json.Marshal(CollectAnswer{Status: "stored", PayloadID: "p", Segment: 2, Nonce: "n_5a0c2e7f9b1d4c83"})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if want := `{"status":"stored","payloadId":"p","segment":2,"nonce":"n_5a0c2e7f9b1d4c83"}`; string(stored) != want {
		t.Errorf("stored answer = %s, want %s", stored, want)
	}
}

func TestSignalResultEncodesNullError(t *testing.T) {
	var result SignalResult
	result.ID = "env.navigator"
	result.V = 1
	result.Ctx = "window"
	result.OK = true
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &fields); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if string(fields["err"]) != "null" {
		t.Errorf(`err = %s, want null (the schema requires the key)`, fields["err"])
	}
}
