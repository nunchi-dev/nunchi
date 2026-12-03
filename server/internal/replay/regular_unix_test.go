//go:build unix

package replay

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// within runs run, and fails the test rather than hang when it blocks: opening a FIFO for reading
// waits for a writer, and reading /dev/zero never ends.
func within(t *testing.T, run func()) {
	t.Helper()
	done := make(chan struct{})
	go func() {
		defer close(done)
		run()
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("blocked on a FIFO or a device")
	}
}

func TestAFIFOOrADeviceIsRefusedWithoutWaitingOrReading(t *testing.T) {
	// repro-replay-sim-net-r5-2: a FIFO and /dev/zero report size 0, so a size check alone lets
	// them through; one waits for a writer and the other never ends.
	files := map[string][]byte{"client/signals.jsonl": []byte("{}\n"), "network/h1-request.bin": []byte("GET")}
	bundle := writeBundle(t, files, nil, nil)
	fifo := filepath.Join(bundle.Root, "client", "signals.jsonl")
	device := filepath.Join(bundle.Root, "network", "h1-request.bin")
	for _, p := range []string{fifo, device} {
		if err := os.Remove(p); err != nil {
			t.Fatal(err)
		}
	}
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/dev/zero", device); err != nil {
		t.Fatal(err)
	}
	var (
		report               VerifyReport
		fifoErr, deviceErr   error
		openFIFO, openDevice error
	)
	within(t, func() {
		report = bundle.Verify(nil)
		_, fifoErr = bundle.ReadFile("client/signals.jsonl")
		_, deviceErr = bundle.ReadFile("network/h1-request.bin")
	})
	if len(report.Problems) != 2 || report.Problems[0].Kind != "not-regular-file" || report.Problems[1].Kind != "not-regular-file" {
		t.Fatalf("%+v", report.Problems)
	}
	if !errors.Is(fifoErr, errNotRegular) || !errors.Is(deviceErr, errNotRegular) {
		t.Fatalf("ReadFile: %v, %v", fifoErr, deviceErr)
	}
	manifest := filepath.Join(bundle.Root, ManifestName)
	if err := os.Remove(manifest); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(manifest, 0o644); err != nil {
		t.Fatal(err)
	}
	within(t, func() { _, openFIFO = OpenBundle(bundle.Root) })
	if err := os.Remove(manifest); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/dev/zero", manifest); err != nil {
		t.Fatal(err)
	}
	within(t, func() { _, openDevice = OpenBundle(bundle.Root) })
	if !errors.Is(openFIFO, errNotRegular) || !errors.Is(openDevice, errNotRegular) {
		t.Fatalf("OpenBundle: %v, %v", openFIFO, openDevice)
	}
}
