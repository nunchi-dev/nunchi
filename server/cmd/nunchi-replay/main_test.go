package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func labFixture(t *testing.T) string {
	t.Helper()
	dir := filepath.Join("..", "..", "..", "repro", "fixtures", "bundles", "lab-chromium-segments")
	if _, err := os.Stat(filepath.Join(dir, "manifest.json")); err != nil {
		t.Skipf("lab fixture not available: %v", err)
	}
	return dir
}

func runCommand(args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), args, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

func TestVerifyLabFixture(t *testing.T) {
	code, out, errOut := runCommand("verify", labFixture(t))
	if code != exitOK || !strings.HasPrefix(out, "ok: 4 files") {
		t.Fatalf("code %d\n%s%s", code, out, errOut)
	}
	code, out, _ = runCommand("verify", "-json", labFixture(t))
	var report struct {
		OK         bool   `json:"ok"`
		MerkleRoot string `json:"merkleRoot"`
	}
	if code != exitOK || json.Unmarshal([]byte(out), &report) != nil || !report.OK || len(report.MerkleRoot) != 64 {
		t.Fatalf("json report %s", out)
	}
}

func TestCheckAndRecomputeWithoutNetworkEvidence(t *testing.T) {
	code, out, _ := runCommand("check", labFixture(t))
	if code != exitOK || !strings.Contains(out, "no network evidence") {
		t.Fatalf("check: %d %s", code, out)
	}
	outDir := t.TempDir()
	code, out, errOut := runCommand("recompute", "-bundle", labFixture(t), "-out", outDir, "ja4=ja4-v1")
	if code != exitOK || !strings.Contains(out, "no network derivations") {
		t.Fatalf("recompute: %d %s %s", code, out, errOut)
	}
	if entries, _ := os.ReadDir(outDir); len(entries) != 0 {
		t.Fatal("nothing is written without derivations")
	}
}

func TestIngestReplaysAgainstALocalServer(t *testing.T) {
	var (
		mu   sync.Mutex
		seen = map[string]bool{}
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload struct {
			SID       string `json:"sid"`
			PayloadID string `json:"payloadId"`
		}
		body, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(body, &payload)
		mu.Lock()
		defer mu.Unlock()
		if seen[payload.SID+payload.PayloadID] {
			_, _ = w.Write([]byte(`{"status":"duplicate"}`))
			return
		}
		seen[payload.SID+payload.PayloadID] = true
		_, _ = w.Write([]byte(`{"status":"stored"}`))
	}))
	defer server.Close()
	code, out, errOut := runCommand("ingest", "-url", server.URL+"/collect", "-duplicates", labFixture(t))
	if code != exitOK || strings.Count(out, " ok ") != 6 {
		t.Fatalf("ingest: %d\n%s%s", code, out, errOut)
	}
	code, _, errOut = runCommand("ingest", "-url", "https://collect.example.com/collect", labFixture(t))
	if code != exitError || !strings.Contains(errOut, "not a loopback address") {
		t.Fatalf("remote target: %d %s", code, errOut)
	}
}

func TestUsageErrors(t *testing.T) {
	for _, args := range [][]string{{}, {"nope"}, {"verify"}, {"extract", "x.pcapng"}, {"recompute", "-bundle", "x"}} {
		if code, _, _ := runCommand(args...); code != exitError {
			t.Errorf("%v: exit %d", args, code)
		}
	}
	if code, out, _ := runCommand("version"); code != exitOK || !strings.HasPrefix(out, "nunchi-replay ") {
		t.Fatalf("version: %d %s", code, out)
	}
}
