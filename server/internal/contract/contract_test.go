package contract

import (
	"encoding/json"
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
