package replay

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"sync"
	"testing"

	"github.com/nunchi-dev/nunchi/server/internal/canonjson"
)

// helloCapture stands in for a capture module (track W3): an accept loop that reads each
// connection's ClientHello the way tlscap does before crypto/tls takes over, and derives a value
// from it. Here the derived value is the SHA-256 of the message; tlscap derives JA3/JA4.
type helloCapture struct{}

func (helloCapture) Name() string      { return "hello-capture" }
func (helloCapture) Outputs() []string { return []string{"clientHelloSha256"} }

func (helloCapture) Replay(ctx context.Context, ev *Evidence) (map[string]Derivation, error) {
	var (
		mu      sync.Mutex
		digests []any
		remotes []string
	)
	_, err := Serve(ctx, ev.AllFlows(), false, func(l net.Listener) error {
		for {
			conn, err := l.Accept()
			if err != nil {
				return err
			}
			go func() {
				defer conn.Close()
				message, _, err := ReadClientHello(conn)
				if err != nil {
					return
				}
				sum := sha256.Sum256(message)
				mu.Lock()
				digests = append(digests, hex.EncodeToString(sum[:]))
				remotes = append(remotes, conn.RemoteAddr().String())
				mu.Unlock()
			}()
		}
	})
	if err != nil {
		return nil, err
	}
	if len(digests) == 0 {
		return nil, nil
	}
	return map[string]Derivation{
		"clientHelloSha256": {Algo: "client-hello-sha256-v1", Value: digests},
		"clientAddress":     {Algo: "client-address-v1", Value: remotes},
		"notCaptured":       {Algo: "not-captured-v1"},
	}, nil
}

type failingModule struct{}

func (failingModule) Name() string      { return "broken" }
func (failingModule) Outputs() []string { return nil }
func (failingModule) Replay(context.Context, *Evidence) (map[string]Derivation, error) {
	return nil, errors.New("boom")
}

// TestReplayedDerivationsEqualTheOriginal is the replay contract in miniature: a capture made
// from a TLS connection is replayed through a capture module over virtual sockets, and the value
// it derives equals the one derived from the stored ClientHello at ingest time.
func TestReplayedDerivationsEqualTheOriginal(t *testing.T) {
	record := realClientHello(t)
	stored := record[5:]
	capture := pcapngBytes(t, conversation(clientAddr, serverAddr, 31337, split(record, 100, 200), []byte{22, 3, 3}))
	sum := sha256.Sum256(stored)
	// What the capture server wrote at ingest time: derived/network.json in the contract's shape,
	// a value only for outputs whose inputs were captured.
	original, err := canonjson.Marshal(map[string]any{
		"algorithms": map[string]any{
			"clientAddress": "client-address-v1", "clientHelloSha256": "client-hello-sha256-v1",
			"notCaptured": "not-captured-v1",
		},
		"derivedVersion": 1,
		"values": map[string]any{
			"clientHelloSha256": []any{hex.EncodeToString(sum[:])},
			"clientAddress":     []any{clientAddr.String()},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	bundle := writeBundle(t, map[string][]byte{
		"network/handshake.pcapng":    capture,
		"network/tls-clienthello.bin": stored,
		NetworkDerivedPath:            append(original, '\n'),
	}, nil, nil)
	evidence, err := LoadEvidence(bundle, nil)
	if err != nil {
		t.Fatal(err)
	}
	derived, failures, err := Recompute(context.Background(), evidence, []Module{helloCapture{}, failingModule{}})
	if err != nil {
		t.Fatal(err)
	}
	if failures["broken"] == nil || len(failures) != 1 {
		t.Fatalf("failures %v", failures)
	}
	stored2, _ := bundle.ReadFile(NetworkDerivedPath)
	if string(derived) != string(stored2) {
		t.Fatalf("replayed %s\noriginal %s", derived, stored2)
	}
	for _, item := range CheckNetwork(evidence) {
		if item.Status == "mismatch" {
			t.Fatalf("check: %+v", item)
		}
	}
}

func TestRecomputeWithoutModulesProducesNothing(t *testing.T) {
	bundle := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, nil)
	evidence, err := LoadEvidence(bundle, map[string]string{"ja4": "ja4-v2"})
	if err != nil {
		t.Fatal(err)
	}
	if evidence.Algorithms["ja4"] != "ja4-v2" {
		t.Fatal("overrides are applied")
	}
	derived, failures, err := Recompute(context.Background(), evidence, nil)
	if derived != nil || len(failures) != 0 || err != nil {
		t.Fatalf("%s %v %v", derived, failures, err)
	}
}

func TestServeStopsWhenTheServerFails(t *testing.T) {
	flows := []Flow{{Client: clientAddr, Server: serverAddr, Chunks: [][]byte{[]byte("x")}}}
	_, err := Serve(context.Background(), flows, true, func(net.Listener) error { return errors.New("bind failed") })
	if err == nil || err.Error() != "bind failed" {
		t.Fatalf("err %v", err)
	}
}

func TestRegisterRejectsDuplicates(t *testing.T) {
	Register(helloCapture{})
	defer func() {
		registryMu.Lock()
		delete(registry, "hello-capture")
		registryMu.Unlock()
		if recover() == nil {
			t.Fatal("second Register did not panic")
		}
	}()
	if len(Modules()) != 1 {
		t.Fatal("module not registered")
	}
	Register(helloCapture{})
}

type badIDModule struct{}

func (badIDModule) Name() string      { return "bad-id" }
func (badIDModule) Outputs() []string { return []string{"ja4"} }
func (badIDModule) Replay(context.Context, *Evidence) (map[string]Derivation, error) {
	return map[string]Derivation{"ja4": {Algo: "JA4 latest", Value: "t13d"}}, nil
}

func TestRecomputeRejectsInvalidAlgorithmIDs(t *testing.T) {
	bundle := writeBundle(t, map[string][]byte{"client/signals.jsonl": []byte("{}\n")}, nil, nil)
	evidence, err := LoadEvidence(bundle, nil)
	if err != nil {
		t.Fatal(err)
	}
	derived, failures, err := Recompute(context.Background(), evidence, []Module{badIDModule{}})
	if err != nil || derived != nil || failures["bad-id"] == nil {
		t.Fatalf("derived %s, failures %v, err %v", derived, failures, err)
	}
}
