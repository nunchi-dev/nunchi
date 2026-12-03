package ingest

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// writeCountingBlobs counts what a blob store newly stores: the bytes of every blob it did not hold
// yet, and how many manifests are among them. A parts list counts as catalogBytes, as a rebuild
// charges it.
type writeCountingBlobs struct {
	store.Blobs
	mu        sync.Mutex
	written   int64
	manifests int
}

func (b *writeCountingBlobs) add(n int64, manifest bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.written += n
	if manifest {
		b.manifests++
	}
}

func (b *writeCountingBlobs) Put(ctx context.Context, content []byte) (string, error) {
	if had, _ := b.Blobs.Has(ctx, store.Digest(content)); !had {
		b.add(int64(len(content)), bytes.Contains(content, []byte(`"merkleRoot":`)))
	}
	return b.Blobs.Put(ctx, content)
}

func (b *writeCountingBlobs) PutStream(ctx context.Context, want string, r io.Reader, max int64) (int64, error) {
	had, _ := b.Blobs.Has(ctx, want)
	n, err := b.Blobs.PutStream(ctx, want, r, max)
	if err == nil && !had {
		b.add(n, false)
	}
	return n, err
}

func (b *writeCountingBlobs) PutConcat(ctx context.Context, parts []string) (string, int64, error) {
	b.add(catalogBytes(len(parts)), false)
	return b.Blobs.PutConcat(ctx, parts)
}

// Uploading declared blobs one at a time does not rewrite the bundle for each, and what the
// session's reseals store is charged to its network's storage budget like its payloads and
// uploads (review finding server-ingest-api-4: 16 payloads of 128 declared blobs, uploaded one at
// a time, wrote 2,064 manifests and 484 MB while 0.42 MiB was charged).
func TestResealWritesAreBoundedAndCharged(t *testing.T) {
	ctx := context.Background()
	var cb *writeCountingBlobs
	h := newHarnessOver(t, func(c *Config) {
		c.Rates.StoredPerPrefix, c.Rates.StoredWindow = 1<<40, 24*time.Hour
	}, func(mem *store.MemoryBlobs, _ func() time.Time) store.Blobs {
		cb = &writeCountingBlobs{Blobs: mem}
		return cb
	})
	h.openConn(0x0a0a)
	sess := h.session()
	cookie := h.cookie(sess.SID)
	nonce := sess.Nonce
	const payloads, perPayload = 16, 128
	for i := range payloads {
		var refs []map[string]any
		var contents [][]byte
		for j := range perPayload {
			c := []byte(fmt.Sprintf("blob %d.%d", i, j))
			contents = append(contents, c)
			refs = append(refs, uploadRef(c, "application/octet-stream"))
		}
		mode := "delta"
		if i == 0 {
			mode = "full"
		}
		_, stored, raw := h.collect(payload(sess.SID, nonce, payloadOpts{payloadID: uuid(i + 1), mode: mode, blobs: refs}), nil)
		if stored.Status != "stored" {
			t.Fatalf("payload %d = %s", i+1, raw)
		}
		nonce = stored.Nonce
		for _, c := range contents {
			if r := h.do(http.MethodPut, "/blobs/"+store.Digest(c), c, cookie); r.status != http.StatusCreated {
				t.Fatalf("upload = %d %s", r.status, r.body)
			}
		}
		h.sealPending() // the maintenance loop's sweep, a minute later
	}
	m := h.manifest(sess.SID)
	if len(m.MissingBlobs) != 0 || len(blobFiles(m)) != payloads*perPayload {
		t.Fatalf("the bundle holds %d blobs and misses %d", len(blobFiles(m)), len(m.MissingBlobs))
	}
	// The session's first reseal, one per payload, and per minute of uploads one at once and one
	// by the sweep.
	if most := 1 + payloads + 2*payloads; cb.manifests > most {
		t.Errorf("%d manifests were written; at most %d", cb.manifests, most)
	}
	notes, err := h.st.SessionNotes(ctx, sess.SID)
	if err != nil {
		t.Fatal(err)
	}
	charged, err := h.st.Used(ctx, "stored-prefix", notes[notePrefix], 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	// Everything stored is charged but the connection's captures, which came before the session.
	if cb.written > charged+(16<<10) {
		t.Errorf("%d bytes were stored and %d charged", cb.written, charged)
	}
	t.Logf("%d manifests, %d bytes stored, %d bytes charged", cb.manifests, cb.written, charged)
}
