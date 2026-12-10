package replay

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestAListedPathThatIsNotARegularFileIsNotRead(t *testing.T) {
	// repro-replay-sim-net-r5-2: only a regular file's size bounds what reading it returns.
	bundle := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, nil)
	target := filepath.Join(bundle.Root, "client", "signals.jsonl")
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := bundle.ReadFile("client/signals.jsonl"); !errors.Is(err, errNotRegular) {
		t.Fatalf("ReadFile: %v", err)
	}
	if problems := bundle.Verify(nil).Problems; len(problems) != 1 || problems[0].Kind != "not-regular-file" {
		t.Fatalf("%+v", problems)
	}
	manifest := filepath.Join(bundle.Root, ManifestName)
	if err := os.Remove(manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(manifest, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenBundle(bundle.Root); !errors.Is(err, errNotRegular) {
		t.Fatalf("OpenBundle: %v", err)
	}
}
