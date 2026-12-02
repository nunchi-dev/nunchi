package probe

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

// MemorySink keeps observations in memory. It is meant for tests and for single-process labs.
type MemorySink struct {
	mu   sync.Mutex
	obs  []Observation
	cond *sync.Cond
}

// NewMemorySink returns an empty MemorySink.
func NewMemorySink() *MemorySink {
	s := &MemorySink{}
	s.cond = sync.NewCond(&s.mu)
	return s
}

// Observe stores a copy of obs.
func (s *MemorySink) Observe(_ context.Context, obs Observation) error {
	obs.Record = append([]byte(nil), obs.Record...)
	s.mu.Lock()
	s.obs = append(s.obs, obs)
	s.cond.Broadcast()
	s.mu.Unlock()
	return nil
}

// All returns every observation in arrival order.
func (s *MemorySink) All() []Observation {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.obs)
}

// ByToken returns the observations attributed to token, in arrival order.
func (s *MemorySink) ByToken(token string) []Observation {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Observation
	for _, o := range s.obs {
		if o.Token == token {
			out = append(out, o)
		}
	}
	return out
}

// WaitFor blocks until pred holds for the stored observations or ctx is done.
func (s *MemorySink) WaitFor(ctx context.Context, pred func([]Observation) bool) error {
	stop := context.AfterFunc(ctx, func() {
		s.mu.Lock()
		s.cond.Broadcast()
		s.mu.Unlock()
	})
	defer stop()
	s.mu.Lock()
	defer s.mu.Unlock()
	for !pred(s.obs) {
		if err := ctx.Err(); err != nil {
			return err
		}
		s.cond.Wait()
	}
	return nil
}

// Unattributed is the directory DirSink uses for observations without a token.
const Unattributed = "_unattributed"

// DirSink appends observations to files laid out like evidence bundles:
// <Root>/<token>/network/<file>.jsonl, and <Root>/_unattributed/... for records without a token.
// Each record is written with a single O_APPEND write, so several processes (for example two
// STUN instances sharing a volume) can append to the same file.
type DirSink struct {
	Root string

	mu sync.Mutex
}

// Observe appends obs.Record and a newline to the session's file.
func (d *DirSink) Observe(_ context.Context, obs Observation) error {
	if d.Root == "" {
		return errors.New("probe: DirSink without root")
	}
	dir := Unattributed
	if obs.Token != "" {
		norm, ok := NormalizeToken(obs.Token)
		if !ok {
			return fmt.Errorf("probe: malformed token %q", obs.Token)
		}
		dir = norm
	}
	if !filePattern.MatchString(obs.File) {
		return fmt.Errorf("probe: invalid bundle file %q", obs.File)
	}
	if len(obs.Record) == 0 || bytes.ContainsAny(obs.Record, "\r\n") {
		return errors.New("probe: record must be one non-empty line")
	}
	path := filepath.Join(d.Root, dir, filepath.FromSlash(obs.File))
	line := make([]byte, 0, len(obs.Record)+1)
	line = append(line, obs.Record...)
	line = append(line, '\n')

	d.mu.Lock()
	defer d.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o640)
	if err != nil {
		return err
	}
	_, werr := f.Write(line)
	cerr := f.Close()
	return errors.Join(werr, cerr)
}

// MultiSink sends every observation to all sinks and joins their errors.
func MultiSink(sinks ...Sink) Sink {
	return SinkFunc(func(ctx context.Context, obs Observation) error {
		var errs []error
		for _, s := range sinks {
			if err := s.Observe(ctx, obs); err != nil {
				errs = append(errs, err)
			}
		}
		return errors.Join(errs...)
	})
}
