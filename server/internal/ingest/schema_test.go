package ingest

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

const repoRoot = "../../.."

func TestEmbeddedSchemasMatchContract(t *testing.T) {
	entries, err := schemaFS.ReadDir("schemas")
	if err != nil {
		t.Fatal(err)
	}
	contract, err := filepath.Glob(filepath.Join(repoRoot, "schemas", "*.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != len(contract) {
		t.Fatalf("%d embedded schemas, %d in schemas/: run go generate ./internal/ingest", len(entries), len(contract))
	}
	for _, e := range entries {
		embedded, _ := schemaFS.ReadFile("schemas/" + e.Name())
		want, err := os.ReadFile(filepath.Join(repoRoot, "schemas", e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(bytes.ReplaceAll(embedded, []byte("\r\n"), []byte("\n")), bytes.ReplaceAll(want, []byte("\r\n"), []byte("\n"))) {
			t.Errorf("%s differs from schemas/%s: run go generate ./internal/ingest", e.Name(), e.Name())
		}
	}
}

func TestValidatorAcceptsContractExamples(t *testing.T) {
	v, err := NewValidator()
	if err != nil {
		t.Fatal(err)
	}
	for file, id := range map[string]string{
		"collect-payload.example.json":          SchemaCollectPayload,
		"plan-request.example.json":             SchemaPlanRequest,
		"collection-plan.example.json":          SchemaCollectionPlan,
		"evidence-bundle.manifest.example.json": SchemaEvidenceBundle,
		"visitor-report.example.json":           SchemaVisitorReport,
		"report-stats.example.json":             SchemaReportStats,
	} {
		data, err := os.ReadFile(filepath.Join(repoRoot, "schemas", "examples", file))
		if err != nil {
			t.Fatal(err)
		}
		if err := v.Validate(id, data); err != nil {
			t.Errorf("%s: %v", file, err)
		}
	}
	bad := []byte(`{"payloadVersion":1,"sid":"short","nonce":"n_3b7e19c25d4f8a60","payloadId":"not-a-uuid","mode":"full","envDigest":"x","sdk":{"version":"0","buildHash":"d"},"registryVersion":"0.2.0","startedAt":"2026-12-02T09:15:00Z","signals":[]}`)
	if err := v.Validate(SchemaCollectPayload, bad); err == nil {
		t.Error("invalid payload accepted")
	}
}

func TestEnvDigestMatchesContractExample(t *testing.T) {
	data, err := os.ReadFile(filepath.Join(repoRoot, "schemas", "examples", "plan-request.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	var req struct {
		EnvDigest string          `json:"envDigest"`
		Env       json.RawMessage `json:"env"`
	}
	if err := json.Unmarshal(data, &req); err != nil {
		t.Fatal(err)
	}
	got, err := EnvDigest(req.Env)
	if err != nil {
		t.Fatal(err)
	}
	if got != req.EnvDigest {
		t.Errorf("EnvDigest = %s, example says %s", got, req.EnvDigest)
	}
}

func TestCanonicalJSONMatchesJavaScript(t *testing.T) {
	// Expected outputs were produced with JSON.stringify in Node.js 24. JSON.stringify keeps
	// U+2028, non-ASCII letters and <&> literal and escapes control characters as \u00XX.
	lineSep, eAcute := string(rune(0x2028)), string(rune(0xe9))
	ctrl := `\` + "u0001"
	cases := []struct{ in, want string }{
		{`{"b":1,"a":[1.50,2e0,-0]}`, `{"a":[1.5,2,0],"b":1}`},
		{`{"s":"<&>` + lineSep + eAcute + ctrl + `\"\\\n"}`, `{"s":"<&>` + lineSep + eAcute + ctrl + `\"\\\n"}`},
		{`{"s":"` + `\` + `u2028` + `\` + `u00e9"}`, `{"s":"` + lineSep + eAcute + `"}`},
		{`[1e21,1e-7,123456789012345680000,0.000001]`, `[1e+21,1e-7,123456789012345680000,0.000001]`},
		{`[1.25,100,0.1,1.7976931348623157e308]`, `[1.25,100,0.1,1.7976931348623157e+308]`},
		{`{"` + eAcute + `":1,"z":2,"A":3}`, `{"A":3,"z":2,"` + eAcute + `":1}`},
	}
	for _, tc := range cases {
		got, err := canonjson.Canonicalize([]byte(tc.in))
		if err != nil {
			t.Fatalf("%s: %v", tc.in, err)
		}
		if string(got) != tc.want {
			t.Errorf("CanonicalJSON(%s) = %s, want %s", tc.in, got, tc.want)
		}
	}
}
