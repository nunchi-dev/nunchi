package ingest

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/match"
)

// revisitResult saves a re-visit test on the first session and returns the second session's
// result of it.
func (h *harness) revisitResult(first, second string) map[string]any {
	h.t.Helper()
	rec := h.demoCall(http.MethodPost, "/v1/revisit-tests", first, `{}`)
	var test map[string]any
	json.Unmarshal(rec.Body.Bytes(), &test)
	id, _ := test["testId"].(string)
	if rec.Code != http.StatusCreated {
		h.t.Fatalf("POST /v1/revisit-tests = %d %s", rec.Code, rec.Body)
	}
	rec = h.demoCall(http.MethodGet, "/v1/revisit-tests/"+id+"/result", second, "")
	if rec.Code != http.StatusOK {
		h.t.Fatalf("result = %d %s", rec.Code, rec.Body)
	}
	if err := h.svc.Validator().Validate(SchemaRevisitResult, rec.Body.Bytes()); err != nil {
		h.t.Errorf("the result does not follow the schema: %v\n%s", err, rec.Body)
	}
	var result map[string]any
	json.Unmarshal(rec.Body.Bytes(), &result)
	return result
}

var matchLayers = map[string]string{"browserFP": "b1", "deviceFP": "d1", "networkFP": "n1"}

// matchRecords are browserRecords with the rest of what match-v0's hard attributes read: colour and
// pixel depth, touch points and the CPU architecture (engine.math's NaN sign byte).
func matchRecords() []map[string]any {
	records := browserRecords()
	for _, r := range records {
		raw, _ := r["raw"].(map[string]any)
		switch r["id"] {
		case "env.screen":
			raw["colorDepth"], raw["pixelDepth"] = 24, 24
		case "env.hardware":
			raw["maxTouchPoints"] = 0
		}
	}
	return append(records, record("engine.math", map[string]any{"nanSignByte": 255}))
}

func TestRevisitMatch(t *testing.T) {
	for _, tc := range []struct {
		name          string
		canvas, noise string
		outcome       string
		held          string
	}{
		// The same hashes, and a canvas that no defense alters: every attribute agrees.
		{name: "same", canvas: "c1", noise: "none", outcome: "same-visitor"},
		// The same hashes, but a canvas noised per site cannot vouch for the hardware: match-v0
		// holds the link back and calls it probable.
		{name: "noised canvas", canvas: "c1", noise: "per-site", outcome: "probable-link", held: "hardware-noise:canvas"},
		// A canvas that changed without noise: other hardware.
		{name: "other canvas", canvas: "c2", noise: "none", outcome: "probable-link", held: "hardware-differs:canvas"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := demoHarness(t)
			first := h.visitWith(1, matchRecords())
			h.analyseSuite(first, matchLayers, map[string]string{"render.canvas2d": "c1", "audio.offline.compressor": "a1"}, true, tc.noise)
			h.now = h.now.Add(time.Minute)
			second := h.visitWith(2, matchRecords())
			h.analyseSuite(second, matchLayers, map[string]string{"render.canvas2d": tc.canvas, "audio.offline.compressor": "a1"}, true, tc.noise)
			result := h.revisitResult(first, second)
			if result["algorithm"] != "match-v0" || result["outcome"] != tc.outcome {
				t.Fatalf("result = %v", result)
			}
			th, _ := result["thresholds"].(map[string]any)
			if th["low"] != 0.65 || th["high"] != 0.85 {
				t.Errorf("thresholds = %v", result["thresholds"])
			}
			if score, ok := result["score"].(float64); !ok || (tc.held == "" && score < 0.85) || score < 0.65 || score > 1 {
				t.Errorf("score = %v", result["score"])
			}
			held, _ := result["held"].([]any)
			if tc.held != "" && !slices.Contains(held, any(tc.held)) || tc.held == "" && (held == nil || len(held) != 0) {
				t.Errorf("held = %v, want %q", result["held"], tc.held)
			}
			if at(result, "changed", "storageCleared") != true {
				t.Errorf("changed = %v", result["changed"])
			}
		})
	}
}

// A profile too thin for match-v0 to judge (here, no audio hash and a canvas hash of another
// normalisation) and a test saved before match-v0 both leave the outcome to the layers.
func TestRevisitMatchFallsBackToLayers(t *testing.T) {
	h := demoHarness(t)
	first := h.visitBrowser(1)
	h.analyse(first, matchLayers, map[string]string{"render.canvas2d": "c1"})
	h.now = h.now.Add(time.Minute)
	second := h.visitBrowser(2)
	h.analyse(second, map[string]string{"browserFP": "b2", "deviceFP": "d1", "networkFP": "n1"}, map[string]string{"render.canvas2d": "c1"})
	result := h.revisitResult(first, second)
	if result["algorithm"] != "revisit-layers-v1" || result["outcome"] != "probable-link" ||
		result["score"] != nil || result["thresholds"] != nil || result["held"] != nil {
		t.Fatalf("thin profile = %v", result)
	}

	h = demoHarness(t)
	first = h.visitWith(1, matchRecords())
	h.analyseSuite(first, matchLayers, map[string]string{"render.canvas2d": "c1", "audio.offline.compressor": "a1"}, true, "per-site")
	rec := h.demoCall(http.MethodPost, "/v1/revisit-tests", first, `{}`)
	var test map[string]any
	json.Unmarshal(rec.Body.Bytes(), &test)
	id, _ := test["testId"].(string)
	ctx := context.Background()
	saved, _, err := h.st.Revisit(ctx, id)
	if err != nil || saved.Profile == nil || !saved.Profile.Sealed {
		t.Fatalf("saved test = %+v %v", saved, err)
	}
	// What a test saved before match-v0 looked like.
	saved.Profile = nil
	if err := h.st.SaveRevisit(ctx, first, saved); err != nil {
		t.Fatal(err)
	}
	second = h.visitWith(2, matchRecords())
	h.analyseSuite(second, matchLayers, map[string]string{"render.canvas2d": "c1", "audio.offline.compressor": "a1"}, true, "per-site")
	rec = h.demoCall(http.MethodGet, "/v1/revisit-tests/"+id+"/result", second, "")
	if !strings.Contains(rec.Body.String(), `"algorithm":"revisit-layers-v1"`) || !strings.Contains(rec.Body.String(), `"outcome":"same-visitor"`) {
		t.Errorf("old test = %d %s", rec.Code, rec.Body)
	}
}

// The saved profile keeps no raw value but the three that match-v0 compares by more than their
// equality.
func TestRevisitTestSealsTheProfile(t *testing.T) {
	h := demoHarness(t)
	sid := h.visitWith(1, matchRecords())
	h.analyseSuite(sid, matchLayers, map[string]string{"render.canvas2d": "c1", "audio.offline.compressor": "a1"}, true, "per-site")
	rec := h.demoCall(http.MethodPost, "/v1/revisit-tests", sid, `{}`)
	var test map[string]any
	json.Unmarshal(rec.Body.Bytes(), &test)
	saved, _, err := h.st.Revisit(context.Background(), test["testId"].(string))
	if err != nil || saved.Profile == nil {
		t.Fatal(saved, err)
	}
	data, _ := json.Marshal(saved.Profile)
	for _, raw := range []string{"192.0.2", "Asia/Seoul", "NVIDIA", "Win32", "Windows", "en-US", "Chrome", `"c1"`, `"a1"`, "x86"} {
		if strings.Contains(string(data), raw) {
			t.Errorf("the saved profile holds %q: %s", raw, data)
		}
	}
	attrs := saved.Profile.Attrs
	if w, n := attrs["availWidth"], attrs["canvasNoise"]; w.Kind != match.Number || w.Number != 1920 || n.Kind != match.Text || n.Text != "per-site" {
		t.Errorf("kept values = %+v", attrs)
	}
	if v := attrs["browserVersion"]; !strings.HasPrefix(v.Text, "143.") || len(v.Text) != len("143.")+32 {
		t.Errorf("browserVersion = %+v", v)
	}
}

// Of each signal, the latest record of the first context in preference order counts, and only
// when it is ok; a client record that claims the server context, and signals that match-v0 does
// not read, are left out.
func TestReadMatchClient(t *testing.T) {
	lines := strings.Join([]string{
		`{"id":"env.screen","ctx":"worker","ok":true,"raw":{"w":1}}`,
		`{"id":"env.screen","ctx":"window","ok":true,"raw":{"w":2}}`,
		`{"id":"env.screen","ctx":"window","ok":true,"raw":{"w":3}}`,
		`{"id":"env.screen","ctx":"worker","ok":true,"raw":{"w":4}}`,
		`{"id":"env.hardware","ctx":"window","ok":true,"raw":{"h":1}}`,
		`{"id":"env.hardware","ctx":"window","ok":false,"raw":null}`,
		`{"id":"env.intl","ctx":"server","ok":true,"raw":{"tz":"forged"}}`,
		`{"id":"env.intl","ctx":"iframe","ok":true,"raw":{"tz":"x"}}`,
		`{"id":"env.intl","ctx":"zz-new","ok":true,"raw":{"tz":"y"}}`,
		`{"id":"render.canvas2d","ctx":"window","ok":true,"raw":{"c":1}}`,
		`not json`,
	}, "\n")
	got, err := readMatchClient(context.Background(), []byte(lines))
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"env.screen": `{"w":3}`, "env.intl": `{"tz":"x"}`}
	if len(got) != len(want) {
		t.Errorf("got %v", got)
	}
	for id, raw := range want {
		if string(got[id]) != raw {
			t.Errorf("%s = %s, want %s", id, got[id], raw)
		}
	}
}

// The canvas and audio hashes of a matching profile are those of the primary context's entry
// (preference order, then name), under match-profile-v1's normalizers, from a suite that hashes
// with signal-hash-v1.
func TestFingerprintsGiveTheProfileHashes(t *testing.T) {
	read := func(doc string) *analysisView {
		t.Helper()
		v := &analysisView{}
		if err := v.readFingerprints(func(into any) error { return json.Unmarshal([]byte(doc), into) }); err != nil {
			t.Fatal(err)
		}
		return v
	}
	v := read(`{"algorithms":{"signalHash":"signal-hash-v1"},"signals":{
		"render.canvas2d":{"zz":{"hash":"z","norm":"norm-render.canvas2d-v1","ok":true},"aa":{"hash":"a","norm":"norm-render.canvas2d-v1","ok":true},
			"worker":{"hash":"w","norm":"norm-render.canvas2d-v1","ok":true}},
		"audio.offline.compressor":{"window":{"hash":"x","norm":"norm-audio.offline.compressor-v1","ok":false},"worker":{"hash":"y","norm":"norm-audio.offline.compressor-v1","ok":true}}},
		"derived":{"render.canvas2d":{"noiseVerdict":{"algo":"canvas-noise-v1","value":"none"}}}}`)
	// The worker comes before contexts the order does not know; the window's failed audio is no hash.
	if v.canvas != "w" || v.audio != "" || v.canvasNoise != "none" {
		t.Errorf("canvas %q, audio %q, noise %q", v.canvas, v.audio, v.canvasNoise)
	}
	v = read(`{"algorithms":{"signalHash":"signal-hash-v1"},"signals":{
		"render.canvas2d":{"zz":{"hash":"z","norm":"norm-render.canvas2d-v1","ok":true},"aa":{"hash":"a","norm":"norm-render.canvas2d-v1","ok":true}},
		"audio.offline.compressor":{"window":{"hash":"x","norm":"norm-generic-v1","ok":true}}}}`)
	if v.canvas != "a" || v.audio != "" || v.canvasNoise != "" {
		t.Errorf("unknown contexts: canvas %q, audio %q, noise %q", v.canvas, v.audio, v.canvasNoise)
	}
	// Another hash suite gives none.
	v = read(`{"algorithms":{"signalHash":"signal-hash-v2"},"signals":{"render.canvas2d":{"window":{"hash":"c","norm":"norm-render.canvas2d-v1","ok":true}}},
		"derived":{"render.canvas2d":{"noiseVerdict":{"algo":"canvas-noise-v2","value":"none"}}}}`)
	if v.canvas != "" || v.canvasNoise != "" {
		t.Errorf("other suite: canvas %q, noise %q", v.canvas, v.canvasNoise)
	}
}

// A worker record from a shared worker is filed under sharedworker, as the analysis pipeline files
// it (record_context): a dedicated worker's record outranks it.
func TestMatchClientSharedWorker(t *testing.T) {
	lines := strings.Join([]string{
		`{"id":"env.navigator","ctx":"worker","ok":true,"raw":{"globalScope":"[object DedicatedWorkerGlobalScope]","platform":"dedicated"}}`,
		`{"id":"env.navigator","ctx":"worker","ok":true,"raw":{"globalScope":"[object SharedWorkerGlobalScope]","platform":"shared"}}`,
	}, "\n")
	got, err := readMatchClient(context.Background(), []byte(lines))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got["env.navigator"]), `"dedicated"`) {
		t.Errorf("env.navigator = %s, want the dedicated worker's", got["env.navigator"])
	}
	// Alone, the shared worker's record is the one there is.
	got, _ = readMatchClient(context.Background(), []byte(strings.Split(lines, "\n")[1]))
	if !strings.Contains(string(got["env.navigator"]), `"shared"`) {
		t.Errorf("env.navigator alone = %s", got["env.navigator"])
	}
}
