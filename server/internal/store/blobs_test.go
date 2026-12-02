package store

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBlobs(t *testing.T) {
	ctx := context.Background()
	fs, err := NewFSBlobs(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for name, s := range map[string]Blobs{"memory": NewMemoryBlobs(), "fs": fs} {
		t.Run(name, func(t *testing.T) {
			content := []byte("ClientHello bytes")
			d, err := s.Put(ctx, content)
			if err != nil || d != Digest(content) {
				t.Fatalf("Put = %s, %v", d, err)
			}
			if d2, _ := s.Put(ctx, content); d2 != d {
				t.Errorf("second Put returned %s", d2)
			}
			if got, err := s.Get(ctx, d); err != nil || !bytes.Equal(got, content) {
				t.Errorf("Get = %q, %v", got, err)
			}
			if ok, _ := s.Has(ctx, d); !ok {
				t.Errorf("Has = false")
			}
			missing := strings.Repeat("0", 64)
			if _, err := s.Get(ctx, missing); !errors.Is(err, ErrBlobNotFound) {
				t.Errorf("Get(missing) = %v", err)
			}

			upload := []byte("pcm samples")
			if n, err := s.PutStream(ctx, Digest(upload), bytes.NewReader(upload), 64); err != nil || n != int64(len(upload)) {
				t.Errorf("PutStream = %d, %v", n, err)
			}
			if _, err := s.PutStream(ctx, missing, bytes.NewReader(upload), 64); !errors.Is(err, ErrDigestMismatch) {
				t.Errorf("PutStream with a wrong digest: %v", err)
			}
			if _, err := s.PutStream(ctx, Digest(upload), bytes.NewReader(upload), 4); !errors.Is(err, ErrBlobTooLarge) {
				t.Errorf("PutStream above the limit: %v", err)
			}
			if _, err := s.PutStream(ctx, "NOT-A-DIGEST", bytes.NewReader(upload), 64); !errors.Is(err, ErrBadDigest) {
				t.Errorf("PutStream with a bad digest: %v", err)
			}
		})
	}
}

func TestFSBlobsDetectsCorruption(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	s, err := NewFSBlobs(dir)
	if err != nil {
		t.Fatal(err)
	}
	d, _ := s.Put(ctx, []byte("original"))
	if err := os.WriteFile(filepath.Join(dir, d[:2], d), []byte("tampered"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Get(ctx, d); !errors.Is(err, ErrDigestMismatch) {
		t.Errorf("Get of a tampered blob = %v, want ErrDigestMismatch", err)
	}
}
