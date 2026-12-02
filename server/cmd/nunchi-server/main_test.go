package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/ingest"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// TestKeygenExportVerify runs the operator workflow: create a signing key, ingest a payload into
// the data directory, export the session's bundle and verify it with the public key.
func TestKeygenExportVerify(t *testing.T) {
	dir := t.TempDir()
	keyFile, pubFile := filepath.Join(dir, "key.pem"), filepath.Join(dir, "pub.pem")
	if err := keygen([]string{"-out", keyFile, "-pub", pubFile}); err != nil {
		t.Fatal(err)
	}
	if err := keygen([]string{"-out", keyFile}); err == nil {
		t.Fatal("keygen overwrote an existing key")
	}
	signer, err := bundle.LoadSigner(keyFile)
	if err != nil {
		t.Fatal(err)
	}

	data := filepath.Join(dir, "data")
	blobs, err := store.NewFSBlobs(filepath.Join(data, "blobs"))
	if err != nil {
		t.Fatal(err)
	}
	st := store.New(store.NewMemoryBackend(nil), blobs, store.Options{})
	svc, err := ingest.New(ingest.Config{Origin: "lab", Signer: signer, IndexDir: filepath.Join(data, "bundles")}, st)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	call := func(method, path string, body []byte) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, httptest.NewRequest(method, path, bytes.NewReader(body)))
		return rec
	}
	var sess ingest.SessionResponse
	json.Unmarshal(call(http.MethodPost, "/session", nil).Body.Bytes(), &sess)
	example, err := os.ReadFile(filepath.Join("..", "..", "..", "schemas", "examples", "collect-payload.example.json"))
	if err != nil {
		t.Fatal(err)
	}
	var payload map[string]any
	json.Unmarshal(example, &payload)
	payload["sid"], payload["nonce"] = sess.SID, sess.Nonce
	delete(payload, "blobs") // the example references an upload that never happens
	for _, s := range payload["signals"].([]any) {
		delete(s.(map[string]any), "blobRefs")
	}
	body, _ := json.Marshal(payload)
	if rec := call(http.MethodPost, "/collect", body); rec.Code != http.StatusOK {
		t.Fatalf("POST /collect = %d %s", rec.Code, rec.Body.Bytes())
	}

	out := filepath.Join(dir, "export")
	if err := bundleCmd([]string{"export", "-data", data, "-sid", sess.SID, "-out", out}); err != nil {
		t.Fatal(err)
	}
	if err := bundleCmd([]string{"verify", "-pub", pubFile, out}); err != nil {
		t.Fatal(err)
	}
	if err := bundleCmd([]string{"export", "-data", data, "-sid", sess.SID, "-out", filepath.Join(dir, "b.tar"), "-tar"}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(out, "client", "signals.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := bundleCmd([]string{"verify", "-pub", pubFile, out}); err == nil {
		t.Error("verify accepted a tampered bundle")
	}
	m, ok, err := svc.Manifest(context.Background(), sess.SID)
	if err != nil || !ok || m.RegistryVersion != contract.RegistryVersion {
		t.Errorf("manifest = %+v, %v", m, err)
	}
}

func TestVersionFlag(t *testing.T) {
	if err := serve([]string{"-version"}); err != nil {
		t.Fatal(err)
	}
}

func TestReplayNeedsLoopback(t *testing.T) {
	for _, ok := range [][]string{{"127.0.0.1:8443", ""}, {"[::1]:8443", "127.0.0.1:8080"}, {"localhost:8443", ""}} {
		if err := requireLoopback(ok...); err != nil {
			t.Errorf("requireLoopback(%v) = %v", ok, err)
		}
	}
	for _, bad := range [][]string{{":8443", ""}, {"0.0.0.0:8443", ""}, {"127.0.0.1:8443", "192.0.2.1:8080"}, {"lab.example:8443", ""}} {
		if err := requireLoopback(bad...); err == nil {
			t.Errorf("requireLoopback(%v) accepted a non-loopback listener", bad)
		}
	}
	if err := serve([]string{"-replay", "-listen", ":0"}); err == nil {
		t.Error("serve started in replay mode on all interfaces")
	}
}

func TestIPIntelFlags(t *testing.T) {
	data := filepath.Join(t.TempDir(), "data")
	for _, args := range [][]string{
		{"-ip-list", "tor"},                         // no file
		{"-ip-list", "residential=tor.txt"},         // not a list field
		{"-ip-asn-type", "Hosting!=asns.txt"},       // not a type name
		{"-ip-asn", filepath.Join(data, "missing")}, // unreadable source
	} {
		if err := serve(append(args, "-data", data, "-listen", "127.0.0.1:0")); err == nil {
			t.Errorf("serve %v started", args)
		}
	}
	if _, err := os.Stat(data); !os.IsNotExist(err) {
		t.Errorf("a bad IP intelligence source left a data directory behind (%v)", err)
	}
}
