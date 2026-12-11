package ingest

import (
	"archive/tar"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/bundle"
	"github.com/nunchi-dev/nunchi/server/internal/contract"
	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// exportedBlobs notes every read, and lets a test change what a read finds.
type exportedBlobs struct {
	store.Blobs
	mu   sync.Mutex
	gets []string
	hook func(ctx context.Context, digest string) ([]byte, error, bool)
}

func (b *exportedBlobs) Get(ctx context.Context, digest string) ([]byte, error) {
	b.mu.Lock()
	b.gets = append(b.gets, digest)
	hook := b.hook
	b.mu.Unlock()
	if hook != nil {
		if content, err, ok := hook(ctx, digest); ok {
			return content, err
		}
	}
	return b.Blobs.Get(ctx, digest)
}

// reset forgets the reads so far and sets the hook.
func (b *exportedBlobs) reset(hook func(ctx context.Context, digest string) ([]byte, error, bool)) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.gets, b.hook = nil, hook
}

func (b *exportedBlobs) read() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return slices.Clone(b.gets)
}

// exportHarness is a session with a sealed bundle, and an admin listener in front of it.
func exportHarness(t *testing.T) (b *exportedBlobs, url, digest string, m *contract.BundleManifest) {
	t.Helper()
	h := newHarnessOver(t, nil, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		b = &exportedBlobs{Blobs: mem}
		return b
	})
	h.openConn(0x0a0a)
	sess := h.session()
	p := h.plan(sess.SID, sess.Nonce, "", exampleEnv)
	if status, _, raw := h.collect(payload(sess.SID, sess.Nonce, payloadOpts{payloadID: uuid(1), planID: p.PlanID, signals: []string{"env.navigator"}}), nil); status != http.StatusOK {
		t.Fatalf("collect = %d %s", status, raw)
	}
	digest, _, _ = h.st.BundleOf(context.Background(), sess.SID)
	m = h.manifest(sess.SID)
	if len(m.Files) < 4 {
		t.Fatalf("the bundle has only %d files", len(m.Files))
	}
	srv := httptest.NewServer(h.svc.AdminHandler("", true))
	t.Cleanup(srv.Close)
	return b, srv.URL + "/admin/v1/bundles/" + sess.SID, digest, m
}

func get(t *testing.T, url string) (*http.Response, []byte, error) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	return resp, body, err
}

// A client says how large a bundle it takes, and a larger one is refused by the sizes in its
// manifest: none of its files is read (analysis-worker-hostile-1, analysis-worker-flow-1).
func TestExportRefusesALargeBundleUnread(t *testing.T) {
	b, url, digest, m := exportHarness(t)
	size, err := bundle.Size(m)
	if err != nil {
		t.Fatal(err)
	}
	b.reset(nil)
	for _, limit := range []int64{1, size - 1} {
		resp, body, err := get(t, fmt.Sprintf("%s?maxBytes=%d", url, limit))
		if err != nil || resp.StatusCode != http.StatusRequestEntityTooLarge || !bytes.Contains(body, []byte(`"bundle-too-large"`)) ||
			resp.Header.Get("Content-Type") != "application/problem+json" {
			t.Errorf("maxBytes=%d: %d %s, %v", limit, resp.StatusCode, body, err)
		}
	}
	if reads := b.read(); !slices.Equal(reads, []string{digest, digest}) { // the manifest, each time
		t.Errorf("a refused export reads %v", reads)
	}

	_, whole, err := get(t, url)
	if err != nil {
		t.Fatal(err)
	}
	for _, limit := range []string{fmt.Sprint(size), fmt.Sprint(size + 1), "9223372036854775807"} {
		resp, body, err := get(t, url+"?maxBytes="+limit)
		if err != nil || resp.StatusCode != http.StatusOK || !bytes.Equal(body, whole) {
			t.Errorf("maxBytes=%s: %d with %d of %d bytes, %v", limit, resp.StatusCode, len(body), len(whole), err)
		}
	}
	for _, limit := range []string{"0", "-1", "1e6", "x", "1.5", "9223372036854775808"} {
		if resp, body, err := get(t, url+"?maxBytes="+limit); err != nil || resp.StatusCode != http.StatusBadRequest || !bytes.Contains(body, []byte(`"bad-parameter"`)) {
			t.Errorf("maxBytes=%s: %d %s, %v", limit, resp.StatusCode, body, err)
		}
	}
}

// A file that is gone is found before the answer begins; one that goes, or changes, while the
// bundle is sent ends the connection, so that nobody takes the part that came for a bundle.
func TestExportThatCannotBeFinishedIsNoAnswer(t *testing.T) {
	b, url, _, m := exportHarness(t)
	victim := m.Files[len(m.Files)-1].SHA256
	content, err := b.Blobs.Get(t.Context(), victim)
	if err != nil {
		t.Fatal(err)
	}
	changed := bytes.Repeat([]byte("X"), len(content))
	for name, hook := range map[string]func() ([]byte, error){
		"gone":    func() ([]byte, error) { return nil, store.ErrBlobNotFound },
		"changed": func() ([]byte, error) { return changed, nil },
	} {
		b.reset(func(_ context.Context, digest string) ([]byte, error, bool) {
			if digest != victim {
				return nil, nil, false
			}
			content, err := hook()
			return content, err, true
		})
		resp, body, err := get(t, url)
		if resp.StatusCode != http.StatusOK || !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Errorf("%s half way: %d with %d bytes, %v", name, resp.StatusCode, len(body), err)
		}
		if bytes.Contains(body, changed) {
			t.Errorf("%s half way: the changed file was sent", name)
		}
	}

	b.reset(nil)
	if err := b.Blobs.Delete(t.Context(), victim); err != nil {
		t.Fatal(err)
	}
	resp, body, err := get(t, url)
	if err != nil || resp.StatusCode != http.StatusInternalServerError || !bytes.Contains(body, []byte(`"internal"`)) {
		t.Errorf("a bundle without one of its files: %d %s, %v", resp.StatusCode, body, err)
	}
	if reads := b.read(); len(reads) != 1 {
		t.Errorf("reads of a bundle without one of its files: %v", reads)
	}
}

// Nothing more is read for a client that hung up.
func TestExportEndsWhenTheClientLeaves(t *testing.T) {
	b, url, digest, _ := exportHarness(t)
	ctx, hangUp := context.WithCancel(t.Context())
	noticed := make(chan bool, 100)
	b.reset(func(ctx context.Context, d string) ([]byte, error, bool) {
		if d != digest { // the first file of the bundle
			hangUp()
			select {
			case <-ctx.Done():
				noticed <- true
			case <-time.After(10 * time.Second):
				noticed <- false
			}
		}
		return nil, nil, false
	})
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if resp, err := http.DefaultClient.Do(req); err == nil {
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
	}
	if !<-noticed {
		t.Fatal("the server does not notice that the client left")
	}
	select {
	case <-noticed:
		t.Error("another file is read for a client that left")
	case <-time.After(200 * time.Millisecond):
	}
}

// The archive of a bundle is what it was: the same bytes as the command line writes.
func TestExportIsTheArchiveOfTheBundle(t *testing.T) {
	b, url, _, m := exportHarness(t)
	resp, body, err := get(t, url)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("export = %d, %v", resp.StatusCode, err)
	}
	var want bytes.Buffer
	if err := bundle.WriteTar(t.Context(), &want, m, b); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(body, want.Bytes()) {
		t.Error("the export is not the bundle's archive")
	}
	files := 0
	for tr := tar.NewReader(&want); ; files++ {
		if _, err := tr.Next(); err == io.EOF {
			break
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if files != len(m.Files)+1 {
		t.Errorf("the archive has %d entries for %d files", files, len(m.Files))
	}
}
