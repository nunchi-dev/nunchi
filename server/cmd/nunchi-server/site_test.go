package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// writeFiles writes the files of a directory and returns it.
func writeFiles(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, content := range files {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

var demoFiles = map[string]string{
	"index.html":                      "<!doctype html><title>demo</title>",
	"favicon.svg":                     "<svg xmlns='http://www.w3.org/2000/svg'/>",
	"assets/index-Abc123.js":          "console.log(1)",
	"assets/index-Abc123.js.map":      "{}",
	"assets/index-Abc123.css":         "body{}",
	"og/default.png":                  "\x89PNG",
	"s/share.css":                     "main{}",
	"s/en/linux/100/index.html":       "<!doctype html><title>shared</title>",
	"data.bin":                        "\x00\x01",
	".env":                            "SECRET=1",
	".git/config":                     "secret",
	"s/.hidden/index.html":            "secret",
	"s/.htaccess":                     "secret",
	"page with space/index.html":      "<!doctype html><title>space</title>",
	"assets/nested/deep/chunk-123.js": "export{}",
}

func TestSite(t *testing.T) {
	dir := writeFiles(t, demoFiles)
	// Beside the directory, where a path that leaves it would lead.
	if err := os.WriteFile(filepath.Join(filepath.Dir(dir), "outside.txt"), []byte("outside"), 0o644); err != nil {
		t.Fatal(err)
	}
	s, err := loadSite(dir)
	if err != nil {
		t.Fatal(err)
	}
	get := func(method, path string, hdr map[string]string) *http.Response {
		t.Helper()
		req := httptest.NewRequest(method, "http://demo.example/", nil)
		req.URL.Path, req.URL.RawQuery, _ = strings.Cut(path, "?")
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		rec := httptest.NewRecorder()
		s.ServeHTTP(rec, req)
		resp := rec.Result()
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" || resp.Header.Get("Cache-Control") == "" {
			t.Errorf("%s %s: headers %v", method, path, resp.Header)
		}
		return resp
	}
	const immutable, page, other = "public, max-age=31536000, immutable", "no-cache", "public, max-age=3600"
	for path, want := range map[string]struct{ file, contentType, cache string }{
		"/":                                {"index.html", "text/html; charset=utf-8", page},
		"/?lang=ko":                        {"index.html", "text/html; charset=utf-8", page},
		"/favicon.svg":                     {"favicon.svg", "image/svg+xml", other},
		"/assets/index-Abc123.js":          {"assets/index-Abc123.js", "text/javascript; charset=utf-8", immutable},
		"/assets/index-Abc123.js.map":      {"assets/index-Abc123.js.map", "application/json", immutable},
		"/assets/index-Abc123.css":         {"assets/index-Abc123.css", "text/css; charset=utf-8", immutable},
		"/assets/nested/deep/chunk-123.js": {"assets/nested/deep/chunk-123.js", "text/javascript; charset=utf-8", immutable},
		"/og/default.png":                  {"og/default.png", "image/png", other},
		"/s/en/linux/100/":                 {"s/en/linux/100/index.html", "text/html; charset=utf-8", page},
		"/data.bin":                        {"data.bin", "application/octet-stream", other},
	} {
		resp := get(http.MethodGet, path, nil)
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK || string(body) != demoFiles[want.file] ||
			resp.Header.Get("Content-Type") != want.contentType || resp.Header.Get("Cache-Control") != want.cache {
			t.Errorf("GET %s = %d %q, %v", path, resp.StatusCode, body, resp.Header)
		}
		// The pages bring their policy with them: the header must not forbid what it allows.
		policy := ""
		if strings.HasSuffix(want.file, ".html") {
			policy = "frame-ancestors 'self'"
		}
		// The module scripts of the SDK's sandboxed frame are loaded with CORS.
		cors := ""
		if strings.HasPrefix(path, "/assets/") {
			cors = "*"
		}
		if resp.Header.Get("Content-Security-Policy") != policy || resp.Header.Get("Access-Control-Allow-Origin") != cors || resp.Header.Get("Access-Control-Allow-Credentials") != "" {
			t.Errorf("GET %s: headers %v", path, resp.Header)
		}
		head := get(http.MethodHead, path, nil)
		if b, _ := io.ReadAll(head.Body); head.StatusCode != http.StatusOK || len(b) != 0 || head.ContentLength != int64(len(body)) {
			t.Errorf("HEAD %s = %d, %d bytes of %d", path, head.StatusCode, len(b), head.ContentLength)
		}
		if again := get(http.MethodGet, path, map[string]string{"If-None-Match": resp.Header.Get("ETag")}); again.StatusCode != http.StatusNotModified {
			t.Errorf("GET %s with its ETag = %d", path, again.StatusCode)
		}
	}
	for path, to := range map[string]string{
		"/index.html":            "/",
		"/s/en/linux/100":        "/s/en/linux/100/",
		"/s/en/linux/100?lang=x": "/s/en/linux/100/?lang=x",
		"/page with space":       "/page%20with%20space/",
	} {
		if resp := get(http.MethodGet, path, nil); resp.StatusCode != http.StatusPermanentRedirect || resp.Header.Get("Location") != to {
			t.Errorf("GET %s = %d to %q, want %q", path, resp.StatusCode, resp.Header.Get("Location"), to)
		}
	}
	for _, path := range []string{
		"/s", "/s/", "/assets", "/assets/", "/og/", "/missing", "/index.html/", "/INDEX.HTML", "/%2e/index.html",
		"/.env", "/.git/config", "/.git/", "/s/.hidden/", "/s/.hidden/index.html", "/s/.htaccess",
		"/../outside.txt", "/..%2foutside.txt", "/assets/../../outside.txt", "/..\\outside.txt", "/assets/..\\..\\outside.txt",
		"//outside.txt", "/C:/Windows/win.ini", "/data.bin:stream", "/data.bin.", "/data.bin ", "/data.bin\x00", "", "outside.txt",
	} {
		resp := get(http.MethodGet, path, nil)
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusNotFound || strings.Contains(string(body), "secret") || strings.Contains(string(body), "outside") {
			t.Errorf("GET %q = %d %q", path, resp.StatusCode, body)
		}
	}
	// A range is served, and a client that asks for many gets no more than the file.
	if resp := get(http.MethodGet, "/assets/index-Abc123.js", map[string]string{"Range": "bytes=0-6"}); resp.StatusCode != http.StatusPartialContent {
		t.Errorf("a range = %d", resp.StatusCode)
	}
	many := "bytes=" + strings.TrimSuffix(strings.Repeat("0-,", 2000), ",")
	if resp := get(http.MethodGet, "/assets/index-Abc123.js", map[string]string{"Range": many}); resp.StatusCode != http.StatusOK || resp.ContentLength != int64(len(demoFiles["assets/index-Abc123.js"])) {
		t.Errorf("2000 ranges = %d, %d bytes", resp.StatusCode, resp.ContentLength)
	}
}

// What is on disk is read at start: a request opens nothing.
func TestSiteIsReadAtStart(t *testing.T) {
	dir := writeFiles(t, map[string]string{"index.html": "before"})
	s, err := loadSite(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte("after"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "later.html"), []byte("later"), 0o644); err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]int{"/": http.StatusOK, "/later.html": http.StatusNotFound} {
		rec := httptest.NewRecorder()
		s.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != want || strings.Contains(rec.Body.String(), "after") {
			t.Errorf("GET %s = %d %q", path, rec.Code, rec.Body)
		}
	}
}

func TestSiteErrors(t *testing.T) {
	if _, err := loadSite(filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Error("a directory that is not there was accepted")
	}
	for name, files := range map[string]map[string]string{
		"no index.html":  {"page.html": "x"},
		"an API route":   {"index.html": "x", "v1/report": "x"},
		"another":        {"index.html": "x", "conn": "x"},
		"in capitals":    {"index.html": "x", "CP/x": "x"},
		"too large":      {"index.html": "x", "big": strings.Repeat("x", maxSiteFile+1)},
		"too many files": manyFiles(maxSiteFiles + 1),
	} {
		if files == nil {
			continue
		}
		if _, err := loadSite(writeFiles(t, files)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if runtime.GOOS == "windows" {
		return // which lets only some users make links
	}
	outside := writeFiles(t, map[string]string{"secret.txt": "secret", "index.html": "x"})
	for _, target := range []string{filepath.Join(outside, "secret.txt"), outside, "index.html"} {
		dir := writeFiles(t, map[string]string{"index.html": "x"})
		if err := os.Symlink(target, filepath.Join(dir, "link")); err != nil {
			t.Fatal(err)
		}
		if _, err := loadSite(dir); err == nil {
			t.Errorf("a link to %s was accepted", target)
		}
	}
}

func manyFiles(n int) map[string]string {
	files := map[string]string{"index.html": "x"}
	for i := range n {
		files[fmt.Sprintf("f%d.txt", i)] = ""
	}
	return files
}
