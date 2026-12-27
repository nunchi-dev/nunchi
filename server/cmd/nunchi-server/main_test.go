package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/nunchi-dev/nunchi/server/cmd/nunchi-server/front"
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

func TestAdminSettings(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, data []byte) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	cert, err := front.SelfSigned([]string{"admin.lab.example"})
	if err != nil {
		t.Fatal(err)
	}
	key, err := x509.MarshalPKCS8PrivateKey(cert.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}
	certPEM := write("cert.pem", pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Certificate[0]}))
	keyPEM := write("key.pem", pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key}))
	token := write("token", []byte(strings.Repeat("k", 40)+"\n"))
	short := write("short", []byte("abc"))
	stats := write("stats", []byte(strings.Repeat("s", 40)))

	for name, c := range map[string]struct {
		f  serveFlags
		ok bool
	}{
		"off":                          {serveFlags{}, true},
		"loopback, plain":              {serveFlags{adminListen: "127.0.0.1:0"}, true},
		"loopback, token":              {serveFlags{adminListen: "[::1]:9000", adminTokenFile: token}, true},
		"all interfaces, plain":        {serveFlags{adminListen: ":9000"}, false},
		"public, token without TLS":    {serveFlags{adminListen: "0.0.0.0:9000", adminTokenFile: token}, false},
		"public, TLS without client":   {serveFlags{adminListen: "0.0.0.0:9000", adminTLSCert: certPEM, adminTLSKey: keyPEM}, false},
		"public, TLS and token":        {serveFlags{adminListen: "0.0.0.0:9000", adminTLSCert: certPEM, adminTLSKey: keyPEM, adminTokenFile: token}, true},
		"public, mutual TLS":           {serveFlags{adminListen: "0.0.0.0:9000", adminTLSCert: certPEM, adminTLSKey: keyPEM, adminClientCA: certPEM}, true},
		"short token":                  {serveFlags{adminListen: "127.0.0.1:0", adminTokenFile: short}, false},
		"client CA without TLS":        {serveFlags{adminListen: "127.0.0.1:0", adminClientCA: certPEM}, false},
		"certificate without key":      {serveFlags{adminListen: "127.0.0.1:0", adminTLSCert: certPEM}, false},
		"admin flags without listen":   {serveFlags{adminTokenFile: token}, false},
		"stats origins":                {serveFlags{adminListen: "127.0.0.1:0", statsOrigins: "https://dash.example,http://localhost:5173", statsTokenFile: stats}, true},
		"stats origins, admin token":   {serveFlags{adminListen: "127.0.0.1:0", statsOrigins: "https://dash.example", adminTokenFile: token}, true},
		"stats origins, no token":      {serveFlags{adminListen: "127.0.0.1:0", statsOrigins: "https://dash.example"}, false},
		"stats origins, mutual TLS":    {serveFlags{adminListen: "0.0.0.0:9000", adminTLSCert: certPEM, adminTLSKey: keyPEM, adminClientCA: certPEM, statsOrigins: "https://dash.example", statsTokenFile: stats}, false},
		"stats origin with a path":     {serveFlags{adminListen: "127.0.0.1:0", statsOrigins: "https://dash.example/", statsTokenFile: stats}, false},
		"stats origin *":               {serveFlags{adminListen: "127.0.0.1:0", statsOrigins: "*", statsTokenFile: stats}, false},
		"stats origins without listen": {serveFlags{statsOrigins: "https://dash.example"}, false},
		"stats token without listen":   {serveFlags{statsTokenFile: stats}, false},
		"stats token alone":            {serveFlags{adminListen: "127.0.0.1:0", statsTokenFile: stats}, true},
		"stats token, short":           {serveFlags{adminListen: "127.0.0.1:0", statsTokenFile: short}, false},
		"stats token, the admin token": {serveFlags{adminListen: "127.0.0.1:0", adminTokenFile: token, statsTokenFile: token}, false},
		"stats token, no admin token":  {serveFlags{adminListen: "0.0.0.0:9000", adminTLSCert: certPEM, adminTLSKey: keyPEM, statsTokenFile: stats}, false},
	} {
		t.Setenv(adminTokenEnv, "")
		t.Setenv(statsTokenEnv, "")
		a, err := adminSettings(c.f)
		if (err == nil) != c.ok {
			t.Errorf("%s: err = %v", name, err)
		}
		if name == "public, mutual TLS" && (a == nil || a.tls.ClientAuth != tls.RequireAndVerifyClientCert) {
			t.Errorf("%s: client certificates are not required", name)
		}
		if name == "stats origins" && (a == nil || !slices.Equal(a.statsOrigins, []string{"https://dash.example", "http://localhost:5173"}) || a.statsToken != strings.Repeat("s", 40)) {
			t.Errorf("%s: %+v", name, a)
		}
		if name == "public, TLS and token" && (a == nil || a.token != strings.Repeat("k", 40)) {
			t.Errorf("%s: token = %+v", name, a)
		}
	}
	// The token may come from the environment instead of a file, but not from both.
	t.Setenv(adminTokenEnv, strings.Repeat("e", 40))
	if a, err := adminSettings(serveFlags{adminListen: "0.0.0.0:9000", adminTLSCert: certPEM, adminTLSKey: keyPEM}); err != nil || a.token != strings.Repeat("e", 40) {
		t.Errorf("token from the environment: %+v, %v", a, err)
	}
	if _, err := adminSettings(serveFlags{adminListen: "127.0.0.1:0", adminTokenFile: token}); err == nil {
		t.Error("a token in both the file and the environment was accepted")
	}
	t.Setenv(adminTokenEnv, "short")
	if _, err := adminSettings(serveFlags{adminListen: "127.0.0.1:0"}); err == nil {
		t.Error("a short token from the environment was accepted")
	}
	// So may the stats token.
	t.Setenv(adminTokenEnv, "")
	t.Setenv(statsTokenEnv, strings.Repeat("v", 40))
	if a, err := adminSettings(serveFlags{adminListen: "127.0.0.1:0", statsOrigins: "https://dash.example"}); err != nil || a.statsToken != strings.Repeat("v", 40) {
		t.Errorf("stats token from the environment: %+v, %v", a, err)
	}
	if _, err := adminSettings(serveFlags{adminListen: "127.0.0.1:0", statsTokenFile: stats}); err == nil {
		t.Error("a stats token in both the file and the environment was accepted")
	}
	if _, err := adminSettings(serveFlags{}); err == nil {
		t.Error("a stats token in the environment without -admin-listen was accepted")
	}
}
