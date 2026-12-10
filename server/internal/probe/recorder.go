package probe

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/nunchi-dev/nunchi/server/internal/store"
)

// MemoryRecorder is a store.Recorder that keeps everything in memory, for tests. It follows the
// evidence store's rules for page nonces: a nonce is open from AddNonce until ConsumeNonce,
// NonceSession resolves open nonces only, ProbeNonce admits an open nonce issued within Window,
// and ObserveNonce refuses a nonce that is not open and an observation over MaxObservationBytes.
type MemoryRecorder struct {
	// Window is the probe window; DefaultProbeWindow when zero.
	Window time.Duration
	// Grace, when positive, turns on the late-observation rule of W3's store (#41): for
	// Grace after a nonce was consumed, ProbeNonce still resolves it and ObserveNonce takes the
	// observations made (Observation.At) after its issue and before its consumption. Later ones
	// are refused as for any closed nonce.
	Grace time.Duration
	// Now returns the current time; time.Now when nil.
	Now func() time.Time

	mu      sync.Mutex
	changed chan struct{}
	nonces  map[string]string
	issued  map[string]time.Time
	usedAt  map[string]time.Time
	byNonce map[string][]store.Observation
	bySess  map[string][]store.Observation
	conns   map[string]*MemoryConn
	series  map[string]*memorySeries // by nonce and series name
}

// memorySeries is what MemoryRecorder keeps of a nonce's series: how many observations it took
// and their distinct values.
type memorySeries struct {
	n        int
	distinct []string
}

// MemoryConn is a connection with what was recorded for it.
type MemoryConn struct {
	Conn         store.Conn
	Captures     []MemoryCapture
	Observations []store.Observation
	Sessions     []string
}

// MemoryCapture is a capture with its content.
type MemoryCapture struct {
	store.Capture
	Content []byte
}

// NewMemoryRecorder returns an empty MemoryRecorder.
func NewMemoryRecorder() *MemoryRecorder {
	return &MemoryRecorder{
		changed: make(chan struct{}),
		nonces:  map[string]string{},
		issued:  map[string]time.Time{},
		usedAt:  map[string]time.Time{},
		byNonce: map[string][]store.Observation{},
		bySess:  map[string][]store.Observation{},
		conns:   map[string]*MemoryConn{},
		series:  map[string]*memorySeries{},
	}
}

// AddNonce registers a nonce as issued to sid now.
func (m *MemoryRecorder) AddNonce(nonce, sid string) {
	now := m.now()
	m.update(func() { m.nonces[nonce], m.issued[nonce] = sid, now })
}

// ConsumeNonce marks a nonce as used by a payload now, as the evidence store does when it accepts
// one.
func (m *MemoryRecorder) ConsumeNonce(nonce string) {
	now := m.now()
	m.update(func() {
		if _, used := m.usedAt[nonce]; !used {
			m.usedAt[nonce] = now
		}
	})
}

func (m *MemoryRecorder) now() time.Time {
	if m.Now != nil {
		return m.Now()
	}
	return time.Now()
}

// ProbeNonce implements ProbeNoncer: the nonce was issued within Window and is not consumed, or
// was consumed less than Grace ago.
func (m *MemoryRecorder) ProbeNonce(_ context.Context, nonce string) (string, bool, error) {
	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	sid, ok := m.nonces[nonce]
	if !ok {
		return "", false, nil
	}
	if used, consumed := m.usedAt[nonce]; consumed {
		if m.Grace > 0 && now.Sub(used) < m.Grace {
			return sid, true, nil
		}
		return "", false, nil
	}
	if now.Sub(m.issued[nonce]) > window(m.Window) {
		return "", false, nil
	}
	return sid, true, nil
}

func window(w time.Duration) time.Duration {
	if w <= 0 {
		return DefaultProbeWindow
	}
	return w
}

func (m *MemoryRecorder) update(f func()) {
	m.mu.Lock()
	f()
	close(m.changed)
	m.changed = make(chan struct{})
	m.mu.Unlock()
}

// OpenConn implements store.Recorder.
func (m *MemoryRecorder) OpenConn(_ context.Context, c store.Conn) error {
	m.update(func() {
		if m.conns[c.ID] == nil {
			m.conns[c.ID] = &MemoryConn{Conn: c}
		}
	})
	return nil
}

// AddCapture implements store.Recorder.
func (m *MemoryRecorder) AddCapture(_ context.Context, connID, kind, mediaType string, content []byte, meta any) (store.Capture, error) {
	capture, err := newCapture(kind, mediaType, content, meta, time.Now())
	if err != nil {
		return capture, err
	}
	m.update(func() {
		c := m.conn(connID)
		c.Captures = append(c.Captures, MemoryCapture{Capture: capture, Content: bytes.Clone(content)})
	})
	return capture, nil
}

// ObserveConn implements store.Recorder.
func (m *MemoryRecorder) ObserveConn(_ context.Context, connID string, obs store.Observation) error {
	m.update(func() { m.conn(connID).Observations = append(m.conn(connID).Observations, obs) })
	return nil
}

// BindConn implements store.Recorder.
func (m *MemoryRecorder) BindConn(_ context.Context, connID, sid string) error {
	m.update(func() {
		c := m.conn(connID)
		if !slices.Contains(c.Sessions, sid) {
			c.Sessions = append(c.Sessions, sid)
		}
	})
	return nil
}

// Errors of MemoryRecorder's ObserveNonce. They stand in for the evidence store's
// store.ErrNonceClosed and store.ErrNonceFull (W3, #41).
var (
	errNonceClosed         = errors.New("probe: the nonce is unknown or used by a payload")
	errObservationTooLarge = errors.New("probe: the observation is over MaxObservationBytes")
)

// ObserveNonce implements store.Recorder: an open nonce takes the observation, and so does a
// nonce consumed less than Grace ago when the observation was made before that.
func (m *MemoryRecorder) ObserveNonce(_ context.Context, nonce string, obs store.Observation) error {
	if len(obs.Data) > MaxObservationBytes {
		return errObservationTooLarge
	}
	now := m.now()
	err := errNonceClosed
	m.update(func() {
		if m.takes(nonce, obs, now) {
			m.byNonce[nonce] = append(m.byNonce[nonce], obs)
			err = nil
		}
	})
	return err
}

// takes reports whether nonce takes obs now: it is open, or it was consumed less than Grace ago
// and obs was made before that. The caller holds m.mu.
func (m *MemoryRecorder) takes(nonce string, obs store.Observation, now time.Time) bool {
	issued, known := m.issued[nonce]
	used, consumed := m.usedAt[nonce]
	late := m.Grace > 0 && now.Sub(used) < m.Grace && !obs.At.Before(issued) && obs.At.Before(used)
	return known && (!consumed || late)
}

// ObserveNonceSeries implements SeriesRecorder as the evidence store does: when ObserveNonce would
// take obs and distinct fits, it numbers obs in the nonce's series and stores it, in one step.
func (m *MemoryRecorder) ObserveNonceSeries(_ context.Context, nonce string, obs store.Observation, series, distinct string, maxDistinct int) error {
	if err := checkSeriesArgs(obs.Data, series, distinct, maxDistinct); err != nil {
		return err
	}
	if len(obs.Data) > MaxObservationBytes {
		return errObservationTooLarge
	}
	now := m.now()
	err := errNonceClosed
	m.update(func() {
		if !m.takes(nonce, obs, now) {
			return
		}
		key := nonce + "\x00" + series
		ser := m.series[key]
		if ser == nil {
			ser = &memorySeries{}
			m.series[key] = ser
		}
		newValue := distinct != "" && !slices.Contains(ser.distinct, distinct)
		if newValue && len(ser.distinct) >= maxDistinct {
			err = ErrSeriesFull
			return
		}
		data, werr := withSeq(ser.n+1, obs.Data)
		if werr != nil {
			err = werr
			return
		}
		ser.n++
		if newValue {
			ser.distinct = append(ser.distinct, distinct)
		}
		obs.Data = data
		m.byNonce[nonce] = append(m.byNonce[nonce], obs)
		err = nil
	})
	return err
}

// ObserveSession implements store.Recorder.
func (m *MemoryRecorder) ObserveSession(_ context.Context, sid string, obs store.Observation) error {
	m.update(func() { m.bySess[sid] = append(m.bySess[sid], obs) })
	return nil
}

// NonceSession implements store.Recorder: the session of an open nonce.
func (m *MemoryRecorder) NonceSession(_ context.Context, nonce string) (string, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sid, ok := m.nonces[nonce]
	if _, consumed := m.usedAt[nonce]; !ok || consumed {
		return "", false, nil
	}
	return sid, true, nil
}

func (m *MemoryRecorder) conn(id string) *MemoryConn {
	c := m.conns[id]
	if c == nil {
		c = &MemoryConn{Conn: store.Conn{ID: id}}
		m.conns[id] = c
	}
	return c
}

// ByNonce returns the observations recorded for nonce, in order.
func (m *MemoryRecorder) ByNonce(nonce string) []store.Observation {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.byNonce[nonce])
}

// Session returns the observations of a session: those recorded for it and for its nonces.
func (m *MemoryRecorder) Session(sid string) []store.Observation {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := slices.Clone(m.bySess[sid])
	for nonce, s := range m.nonces {
		if s == sid {
			out = append(out, m.byNonce[nonce]...)
		}
	}
	return out
}

// Conns returns copies of every connection.
func (m *MemoryRecorder) Conns() []MemoryConn {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]MemoryConn, 0, len(m.conns))
	for _, c := range m.conns {
		out = append(out, MemoryConn{
			Conn:         c.Conn,
			Captures:     slices.Clone(c.Captures),
			Observations: slices.Clone(c.Observations),
			Sessions:     slices.Clone(c.Sessions),
		})
	}
	return out
}

// WaitFor blocks until cond holds or ctx is done. cond may call the inspection methods and read
// state outside the recorder: it is checked after every change and at least every 10 ms.
func (m *MemoryRecorder) WaitFor(ctx context.Context, cond func() bool) error {
	tick := time.NewTicker(10 * time.Millisecond)
	defer tick.Stop()
	for {
		m.mu.Lock()
		changed := m.changed
		m.mu.Unlock()
		if cond() {
			return nil
		}
		select {
		case <-changed:
		case <-tick.C:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func newCapture(kind, mediaType string, content []byte, meta any, at time.Time) (store.Capture, error) {
	sum := sha256.Sum256(content)
	c := store.Capture{Kind: kind, SHA256: hex.EncodeToString(sum[:]), MediaType: mediaType, Bytes: int64(len(content)), At: at.UTC()}
	if meta != nil {
		raw, err := json.Marshal(meta)
		if err != nil {
			return c, err
		}
		c.Meta = raw
	}
	return c, nil
}

// DirRecorder is a store.Recorder over a directory that several probe processes share (the
// probe lab runs two STUN instances in separate containers). It writes plain files with single
// O_APPEND writes and has no retention, so it is for labs, not production:
//
//	<root>/nonces/<nonce>                       session the nonce was issued to
//	<root>/sessions/<sid>/network/<kind>.jsonl  observations, one store.Observation per line
//	<root>/sessions/<sid>/conns                 connections bound to the session, one id per line
//	<root>/pending/<nonce>/network/<kind>.jsonl observations of nonces nobody issued
//	<root>/conns/<id>/conn.json                 the connection
//	<root>/conns/<id>/captures.jsonl            captures, one store.Capture per line
//	<root>/conns/<id>/blobs/<sha256>            capture contents
//	<root>/conns/<id>/network/<kind>.jsonl      per-connection observations
type DirRecorder struct {
	Root string
	// Window is the probe window; DefaultProbeWindow when zero. The lab has no payloads, so its
	// nonces are never consumed; they stop adding probe evidence when the window ends.
	Window time.Duration
	// Now returns the current time; time.Now when nil.
	Now func() time.Time

	mu sync.Mutex
}

var (
	idPattern   = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
	kindPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
)

func (d *DirRecorder) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

func safeID(id string) error {
	if !idPattern.MatchString(id) || strings.Trim(id, ".") == "" {
		return fmt.Errorf("probe: unsafe id %q", id)
	}
	return nil
}

// IssueNonce issues a page nonce for sid, as the front server's store does.
func (d *DirRecorder) IssueNonce(sid string) (string, error) {
	if err := safeID(sid); err != nil {
		return "", err
	}
	nonce := store.NewID("n")
	return nonce, d.write(filepath.Join(d.Root, "nonces", nonce), []byte(sid), false)
}

// SessionDir is where a session's files live.
func (d *DirRecorder) SessionDir(sid string) string { return filepath.Join(d.Root, "sessions", sid) }

// ConnDir is where a connection's files live.
func (d *DirRecorder) ConnDir(id string) string { return filepath.Join(d.Root, "conns", id) }

// SessionConns lists the connections bound to sid.
func (d *DirRecorder) SessionConns(sid string) []string {
	b, _ := os.ReadFile(filepath.Join(d.SessionDir(sid), "conns"))
	var out []string
	for _, id := range strings.Split(string(b), "\n") {
		if id != "" && !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out
}

// OpenConn implements store.Recorder.
func (d *DirRecorder) OpenConn(_ context.Context, c store.Conn) error {
	if err := safeID(c.ID); err != nil {
		return err
	}
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	return d.write(filepath.Join(d.ConnDir(c.ID), "conn.json"), b, false)
}

// AddCapture implements store.Recorder.
func (d *DirRecorder) AddCapture(_ context.Context, connID, kind, mediaType string, content []byte, meta any) (store.Capture, error) {
	if err := errors.Join(safeID(connID), safeID(kind)); err != nil {
		return store.Capture{}, err
	}
	c, err := newCapture(kind, mediaType, content, meta, d.now())
	if err != nil {
		return c, err
	}
	if err := d.write(filepath.Join(d.ConnDir(connID), "blobs", c.SHA256), content, false); err != nil {
		return c, err
	}
	line, err := json.Marshal(c)
	if err != nil {
		return c, err
	}
	return c, d.write(filepath.Join(d.ConnDir(connID), "captures.jsonl"), line, true)
}

// ObserveConn implements store.Recorder.
func (d *DirRecorder) ObserveConn(_ context.Context, connID string, obs store.Observation) error {
	if err := safeID(connID); err != nil {
		return err
	}
	return d.observe(d.ConnDir(connID), obs)
}

// BindConn implements store.Recorder.
func (d *DirRecorder) BindConn(_ context.Context, connID, sid string) error {
	if err := errors.Join(safeID(connID), safeID(sid)); err != nil {
		return err
	}
	return d.write(filepath.Join(d.SessionDir(sid), "conns"), []byte(connID), true)
}

// ObserveNonce implements store.Recorder.
func (d *DirRecorder) ObserveNonce(ctx context.Context, nonce string, obs store.Observation) error {
	if err := safeID(nonce); err != nil {
		return err
	}
	sid, ok, err := d.NonceSession(ctx, nonce)
	if err != nil {
		return err
	}
	if !ok {
		return d.observe(filepath.Join(d.Root, "pending", nonce), obs)
	}
	return d.observe(d.SessionDir(sid), obs)
}

// ObserveNonceSeries implements SeriesRecorder for the processes that share the directory: the
// advisory lock of <root>/series/<nonce>/<series>.json.lock orders them (lockFile), and
// <root>/series/<nonce>/<series>.json keeps the series' count and distinct values. The count is
// replaced in one step before the observation is written, so a crash or a failed write leaves a
// gap in the numbering rather than a partial file or two observations with one place.
func (d *DirRecorder) ObserveNonceSeries(ctx context.Context, nonce string, obs store.Observation, series, distinct string, maxDistinct int) error {
	if err := safeID(nonce); err != nil {
		return err
	}
	if err := checkSeriesArgs(obs.Data, series, distinct, maxDistinct); err != nil {
		return err
	}
	sid, ok, err := d.NonceSession(ctx, nonce)
	if err != nil {
		return err
	}
	dir := filepath.Join(d.Root, "pending", nonce)
	if ok {
		dir = d.SessionDir(sid)
	}
	path := filepath.Join(d.Root, "series", nonce, series+".json")
	unlock, err := lockFile(ctx, path+".lock")
	if err != nil {
		return err
	}
	defer unlock()
	var st struct {
		N        int      `json:"n"`
		Distinct []string `json:"distinct"`
	}
	switch b, err := os.ReadFile(path); {
	case err == nil:
		if err := json.Unmarshal(b, &st); err != nil {
			return err
		}
	case !errors.Is(err, os.ErrNotExist):
		return err
	}
	if distinct != "" && !slices.Contains(st.Distinct, distinct) {
		if len(st.Distinct) >= maxDistinct {
			return ErrSeriesFull
		}
		st.Distinct = append(st.Distinct, distinct)
	}
	st.N++
	data, err := withSeq(st.N, obs.Data)
	if err != nil {
		return err
	}
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if err := writeAtomic(path, b); err != nil {
		return err
	}
	obs.Data = data
	return d.observe(dir, obs)
}

// lockFile takes the exclusive advisory lock of the file path (flock, or LockFileEx on Windows),
// which every process that shares the directory uses, waiting until ctx is done, and returns its
// release. The operating system drops the lock of a process that exits or dies, so no lock
// outlives its holder and none is ever taken over; the file itself stays.
func lockFile(ctx context.Context, path string) (func(), error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o640)
	if err != nil {
		return nil, err
	}
	for {
		ok, err := tryLock(f)
		if err != nil {
			_ = f.Close()
			return nil, err
		}
		if ok {
			return func() {
				_ = unlock(f)
				_ = f.Close()
			}, nil
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, fmt.Errorf("probe: lock %s: %w", path, ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
}

// writeAtomic replaces path with data in one step, through a temporary file renamed over it, so
// that a crash or a full disk never leaves a partial file.
func writeAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+".tmp*")
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	if err := errors.Join(werr, f.Sync(), f.Close()); err != nil {
		_ = os.Remove(f.Name())
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		_ = os.Remove(f.Name())
		return err
	}
	return nil
}

// ObserveSession implements store.Recorder.
func (d *DirRecorder) ObserveSession(_ context.Context, sid string, obs store.Observation) error {
	if err := safeID(sid); err != nil {
		return err
	}
	return d.observe(d.SessionDir(sid), obs)
}

// ProbeNonce implements ProbeNoncer: the nonce file exists and was written within Window.
func (d *DirRecorder) ProbeNonce(ctx context.Context, nonce string) (string, bool, error) {
	if safeID(nonce) != nil {
		return "", false, nil
	}
	fi, err := os.Stat(filepath.Join(d.Root, "nonces", nonce))
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if d.now().Sub(fi.ModTime()) > window(d.Window) {
		return "", false, nil
	}
	return d.NonceSession(ctx, nonce)
}

// NonceSession implements store.Recorder.
func (d *DirRecorder) NonceSession(_ context.Context, nonce string) (string, bool, error) {
	if safeID(nonce) != nil {
		return "", false, nil
	}
	b, err := os.ReadFile(filepath.Join(d.Root, "nonces", nonce))
	if errors.Is(err, os.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	return string(b), true, nil
}

func (d *DirRecorder) observe(dir string, obs store.Observation) error {
	if !kindPattern.MatchString(obs.Kind) {
		return fmt.Errorf("probe: observation kind %q", obs.Kind)
	}
	line, err := json.Marshal(obs)
	if err != nil {
		return err
	}
	return d.write(filepath.Join(dir, "network", obs.Kind+".jsonl"), line, true)
}

// write creates path (with parents) or, with appendLine, appends data and a newline in a single
// write so that processes sharing the directory never interleave lines.
func (d *DirRecorder) write(path string, data []byte, appendLine bool) error {
	if d.Root == "" {
		return errors.New("probe: DirRecorder without root")
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		return err
	}
	if !appendLine {
		return os.WriteFile(path, data, 0o640)
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE, 0o640)
	if err != nil {
		return err
	}
	_, werr := f.Write(append(bytes.Clone(data), '\n'))
	return errors.Join(werr, f.Close())
}
