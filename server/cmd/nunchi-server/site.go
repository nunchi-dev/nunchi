package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path"
	"slices"
	"strings"
	"time"
)

// The static site of -site: the built demo page, served on the origin of the API, so that nothing
// has to terminate TLS in front of the server.
//
// Its files are read once, at start, and served from memory. So a request can name nothing but
// one of these files, costs a lookup and what is sent, and a file that is replaced or added on
// disk shows after the next start.

// Bounds of a site. The demo has a few hundred files that take a few MiB together.
const (
	maxSiteFiles = 4096
	maxSiteFile  = 16 << 20
	maxSiteBytes = 128 << 20
)

// apiPaths are the first segments of the paths that the server itself answers, or reserves. A
// site has no file under any of them.
var apiPaths = []string{"session", "plan", "collect", "blobs", "conn", "v1", "cp", "admin", "healthz"}

// siteTypes are the media types of a site's files, by extension. The system's own table is not
// asked: it differs from host to host, and on some it calls a script plain text.
var siteTypes = map[string]string{
	".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
	".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".json": "application/json", ".map": "application/json", ".webmanifest": "application/manifest+json",
	".txt": "text/plain; charset=utf-8", ".xml": "application/xml", ".wasm": "application/wasm",
	".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
	".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon",
	".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
}

// site serves the files of a directory.
type site struct {
	files     map[string]*siteFile // by URL path
	redirects map[string]string    // paths that are another one's: a directory without its slash, its index.html
	bytes     int64
}

type siteFile struct {
	content                  []byte
	contentType, etag, cache string
}

// loadSite reads the files of a directory. It leaves out files and directories whose name begins
// with a dot. Anything else that is neither, a symbolic link above all, is an error: what is served
// is what is in the directory.
func loadSite(dir string) (*site, error) {
	root, err := os.OpenRoot(dir) // nothing outside it can be opened
	if err != nil {
		return nil, fmt.Errorf("-site: %w", err)
	}
	defer root.Close()
	s := &site{files: map[string]*siteFile{}, redirects: map[string]string{}}
	err = fs.WalkDir(root.FS(), ".", func(name string, d fs.DirEntry, err error) error {
		switch {
		case err != nil:
			return err
		case name == ".":
			return nil
		case strings.HasPrefix(d.Name(), "."):
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		case d.IsDir():
			return nil
		case !d.Type().IsRegular():
			return fmt.Errorf("%s is neither a file nor a directory", name)
		}
		if first, _, _ := strings.Cut(name, "/"); slices.Contains(apiPaths, strings.ToLower(first)) {
			return fmt.Errorf("%s has the path of an API route", name)
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if info.Size() > maxSiteFile || s.bytes+info.Size() > maxSiteBytes || len(s.files) >= maxSiteFiles {
			return fmt.Errorf("%s: a site has at most %d files of %d MiB, %d MiB in all", name, maxSiteFiles, maxSiteFile>>20, maxSiteBytes>>20)
		}
		content, err := fs.ReadFile(root.FS(), name)
		if err != nil {
			return err
		}
		s.add("/"+name, content)
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("-site %s: %w", dir, err)
	}
	if s.files["/"] == nil {
		return nil, fmt.Errorf("-site %s: %w", dir, errors.New("it has no index.html"))
	}
	return s, nil
}

func (s *site) add(name string, content []byte) {
	sum := sha256.Sum256(content)
	f := &siteFile{content: content, contentType: siteTypes[strings.ToLower(path.Ext(name))], etag: `"` + hex.EncodeToString(sum[:16]) + `"`}
	if f.contentType == "" {
		f.contentType = "application/octet-stream"
	}
	switch {
	case strings.HasPrefix(name, "/assets/"): // Vite names these by their content
		f.cache = "public, max-age=31536000, immutable"
	case strings.HasPrefix(f.contentType, "text/html"):
		f.cache = "no-cache"
	default:
		f.cache = "public, max-age=3600"
	}
	s.bytes += int64(len(content))
	if dir, base := path.Split(name); base == "index.html" {
		s.files[dir] = f
		s.redirects[name] = dir
		if dir != "/" {
			s.redirects[strings.TrimSuffix(dir, "/")] = dir
		}
		return
	}
	s.files[name] = f
}

// ServeHTTP answers GET and HEAD.
func (s *site) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	f, ok := s.files[r.URL.Path]
	if !ok {
		h.Set("Cache-Control", "no-cache")
		if to, ok := s.redirects[r.URL.Path]; ok {
			http.Redirect(w, r, (&url.URL{Path: to, RawQuery: r.URL.RawQuery}).String(), http.StatusPermanentRedirect)
			return
		}
		http.NotFound(w, r)
		return
	}
	h.Set("Content-Type", f.contentType)
	h.Set("Cache-Control", f.cache)
	h.Set("ETag", f.etag)
	if strings.HasPrefix(f.contentType, "text/html") {
		// The pages carry a policy of their own in a meta tag, where this directive has no effect.
		h.Set("Content-Security-Policy", "frame-ancestors 'self'")
	}
	if strings.HasPrefix(r.URL.Path, "/assets/") {
		// The SDK's sandboxed frame has an origin of its own and loads its module script with CORS.
		// The files are public and no answer depends on a cookie.
		h.Set("Access-Control-Allow-Origin", "*")
	}
	http.ServeContent(w, r, "", time.Time{}, bytes.NewReader(f.content))
}
