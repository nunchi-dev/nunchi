package replay

import (
	"context"
	"errors"
	"fmt"
	"net"
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

// NetworkDerivedPath is the derived file rebuilt from network evidence. Every file under
// derived/ has exactly one producer (docs/proposals/W6-contract.md); this one is the server's.
const NetworkDerivedPath = "derived/network.json"

// Evidence is the network evidence of one bundle, decoded once for every module.
type Evidence struct {
	Bundle *Bundle
	// Flows holds the TCP flows of every capture file (network/*.pcapng, network/*.pcap).
	Flows map[string][]Flow
	// Algorithms is manifest.algorithms with any overrides applied.
	Algorithms map[string]string
}

// LoadEvidence decodes the bundle's capture files.
func LoadEvidence(b *Bundle, overrides map[string]string) (*Evidence, error) {
	ev := &Evidence{Bundle: b, Flows: make(map[string][]Flow), Algorithms: make(map[string]string)}
	for name, version := range b.Manifest.Algorithms {
		ev.Algorithms[name] = version
	}
	for name, version := range overrides {
		ev.Algorithms[name] = version
	}
	for _, p := range b.Paths() {
		if !IsCapture(p) {
			continue
		}
		data, err := b.ReadFile(p)
		if err != nil {
			return nil, err
		}
		flows, err := ReadFlows(data)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", p, err)
		}
		ev.Flows[p] = flows
	}
	return ev, nil
}

// IsCapture reports whether a bundle path holds packets.
func IsCapture(p string) bool {
	ext := path.Ext(p)
	return strings.HasPrefix(p, "network/") && (ext == ".pcapng" || ext == ".pcap")
}

// AllFlows returns the flows of every capture file, in path order.
func (e *Evidence) AllFlows() []Flow {
	paths := make([]string, 0, len(e.Flows))
	for p := range e.Flows {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var flows []Flow
	for _, p := range paths {
		flows = append(flows, e.Flows[p]...)
	}
	return flows
}

// Module adapts one capture module to the harness. Adapters live in this package (it imports the
// capture packages, never the reverse) and register themselves from an init function.
type Module interface {
	// Name is the capture module, for example "tlscap".
	Name() string
	// Outputs lists the derived values it produces, keyed as in manifest.algorithms ("ja4").
	Outputs() []string
	// Replay feeds the evidence through the capture code and returns derived values by output.
	Replay(ctx context.Context, ev *Evidence) (map[string]any, error)
}

var (
	registryMu sync.Mutex
	registry   = map[string]Module{}
)

// Register adds a module; registering a name twice panics (a programming error).
func Register(m Module) {
	registryMu.Lock()
	defer registryMu.Unlock()
	if _, ok := registry[m.Name()]; ok {
		panic("replay: module registered twice: " + m.Name())
	}
	registry[m.Name()] = m
}

// Modules returns the registered modules sorted by name.
func Modules() []Module {
	registryMu.Lock()
	defer registryMu.Unlock()
	modules := make([]Module, 0, len(registry))
	for _, m := range registry {
		modules = append(modules, m)
	}
	sort.Slice(modules, func(i, j int) bool { return modules[i].Name() < modules[j].Name() })
	return modules
}

// Serve hands flows to serve through a virtual listener, as an accept loop would receive them,
// and returns once the server has closed every connection (or ctx ends). serve must return when
// Accept fails, as net/http and crypto/tls servers do.
func Serve(ctx context.Context, flows []Flow, holdOpen bool, serve func(net.Listener) error) (*Listener, error) {
	listener := NewListener(flows, holdOpen)
	served := make(chan error, 1)
	go func() { served <- serve(listener) }()
	var err error
	select {
	case <-listener.Done():
	case err = <-served:
		served = nil
		if err != nil && !errors.Is(err, net.ErrClosed) {
			_ = listener.Close()
			return listener, err
		}
	case <-ctx.Done():
		err = ctx.Err()
	}
	_ = listener.Close()
	if served != nil {
		select {
		case serveErr := <-served:
			if err == nil && serveErr != nil && !errors.Is(serveErr, net.ErrClosed) {
				err = serveErr
			}
		case <-time.After(5 * time.Second):
			if err == nil {
				err = errors.New("replay: server did not stop after the listener closed")
			}
		}
	}
	return listener, err
}

// Recompute runs the modules over the bundle's network evidence. It returns the canonical
// derived/network.json (nil when no module produced a value) and per-module errors.
func Recompute(ctx context.Context, ev *Evidence, modules []Module) ([]byte, map[string]error, error) {
	values := map[string]any{}
	failures := map[string]error{}
	owner := map[string]string{}
	for _, module := range modules {
		out, err := module.Replay(ctx, ev)
		if err != nil {
			failures[module.Name()] = err
			continue
		}
		for name, value := range out {
			if previous, ok := owner[name]; ok {
				return nil, failures, fmt.Errorf("output %q produced by %s and %s", name, previous, module.Name())
			}
			owner[name] = module.Name()
			values[name] = value
		}
	}
	if len(values) == 0 {
		return nil, failures, nil
	}
	data, err := CanonicalJSON(values)
	if err != nil {
		return nil, failures, err
	}
	return append(data, '\n'), failures, nil
}
