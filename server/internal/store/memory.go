package store

import (
	"bytes"
	"context"
	"maps"
	"slices"
	"strconv"
	"sync"
	"time"
)

type memKind byte

const (
	memString memKind = iota + 1
	memList
	memSet
	memHash
)

type memEntry struct {
	kind    memKind
	str     []byte
	list    [][]byte
	set     map[string]struct{}
	hash    map[string][]byte
	expires time.Time
}

// MemoryBackend is an in-process Backend. Expired keys are removed lazily and by a periodic sweep.
type MemoryBackend struct {
	mu     sync.Mutex
	m      map[string]*memEntry
	now    func() time.Time
	writes int
}

var _ Backend = (*MemoryBackend)(nil)

// NewMemoryBackend returns an empty in-process backend. now may be nil (time.Now).
func NewMemoryBackend(now func() time.Time) *MemoryBackend {
	if now == nil {
		now = time.Now
	}
	return &MemoryBackend{m: make(map[string]*memEntry), now: now}
}

// get returns the live entry for key; the caller holds mu.
func (b *MemoryBackend) get(key string) *memEntry {
	e, ok := b.m[key]
	if !ok {
		return nil
	}
	if !e.expires.IsZero() && !b.now().Before(e.expires) {
		delete(b.m, key)
		return nil
	}
	return e
}

// entry returns the live entry for key, creating one of kind k; the caller holds mu.
func (b *MemoryBackend) entry(key string, k memKind) (*memEntry, error) {
	e := b.get(key)
	if e == nil {
		e = &memEntry{kind: k}
		b.m[key] = e
		b.sweep()
		return e, nil
	}
	if e.kind != k {
		return nil, ErrWrongType
	}
	return e, nil
}

// sweep drops expired keys every 4096 key creations; the caller holds mu.
func (b *MemoryBackend) sweep() {
	b.writes++
	if b.writes%4096 != 0 {
		return
	}
	now := b.now()
	for k, e := range b.m {
		if !e.expires.IsZero() && !now.Before(e.expires) {
			delete(b.m, k)
		}
	}
}

func (b *MemoryBackend) setTTL(e *memEntry, ttl time.Duration) {
	if ttl > 0 {
		e.expires = b.now().Add(ttl)
	} else {
		e.expires = time.Time{}
	}
}

// Get implements Backend.
func (b *MemoryBackend) Get(_ context.Context, key string) ([]byte, bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return nil, false, nil
	}
	if e.kind != memString {
		return nil, false, ErrWrongType
	}
	return slices.Clone(e.str), true, nil
}

// Set implements Backend.
func (b *MemoryBackend) Set(_ context.Context, key string, value []byte, ttl time.Duration) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := &memEntry{kind: memString, str: slices.Clone(value)}
	b.setTTL(e, ttl)
	b.m[key] = e
	b.sweep()
	return nil
}

// SetNX implements Backend.
func (b *MemoryBackend) SetNX(_ context.Context, key string, value []byte, ttl time.Duration) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.get(key) != nil {
		return false, nil
	}
	e := &memEntry{kind: memString, str: slices.Clone(value)}
	b.setTTL(e, ttl)
	b.m[key] = e
	b.sweep()
	return true, nil
}

// Del implements Backend.
func (b *MemoryBackend) Del(_ context.Context, keys ...string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, k := range keys {
		delete(b.m, k)
	}
	return nil
}

// Incr implements Backend.
func (b *MemoryBackend) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	return b.IncrBy(ctx, key, 1, ttl)
}

// IncrBy implements Backend.
func (b *MemoryBackend) IncrBy(_ context.Context, key string, delta int64, ttl time.Duration) (int64, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		e = &memEntry{kind: memString, str: []byte("0")}
		b.setTTL(e, ttl)
		b.m[key] = e
		b.sweep()
	} else if e.kind != memString {
		return 0, ErrWrongType
	}
	n, err := strconv.ParseInt(string(e.str), 10, 64)
	if err != nil {
		return 0, ErrWrongType
	}
	n += delta
	e.str = strconv.AppendInt(nil, n, 10)
	return n, nil
}

// Append implements Backend.
func (b *MemoryBackend) Append(_ context.Context, key string, ttl time.Duration, values ...[]byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	e, err := b.entry(key, memList)
	if err != nil {
		return err
	}
	for _, v := range values {
		e.list = append(e.list, slices.Clone(v))
	}
	b.setTTL(e, ttl)
	return nil
}

// List implements Backend.
func (b *MemoryBackend) List(_ context.Context, key string) ([][]byte, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return nil, nil
	}
	if e.kind != memList {
		return nil, ErrWrongType
	}
	out := make([][]byte, len(e.list))
	for i, v := range e.list {
		out[i] = slices.Clone(v)
	}
	return out, nil
}

// ListRange implements Backend.
func (b *MemoryBackend) ListRange(_ context.Context, key string, start, count int) ([][]byte, int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return nil, 0, nil
	}
	if e.kind != memList {
		return nil, 0, ErrWrongType
	}
	var out [][]byte
	for i := max(start, 0); i < len(e.list) && len(out) < count; i++ {
		out = append(out, slices.Clone(e.list[i]))
	}
	return out, len(e.list), nil
}

// AddMembers implements Backend.
func (b *MemoryBackend) AddMembers(_ context.Context, key string, ttl time.Duration, members ...string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	e, err := b.entry(key, memSet)
	if err != nil {
		return err
	}
	if e.set == nil {
		e.set = make(map[string]struct{})
	}
	for _, m := range members {
		e.set[m] = struct{}{}
	}
	b.setTTL(e, ttl)
	return nil
}

// Members implements Backend.
func (b *MemoryBackend) Members(_ context.Context, key string) ([]string, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return nil, nil
	}
	if e.kind != memSet {
		return nil, ErrWrongType
	}
	return slices.Collect(maps.Keys(e.set)), nil
}

// HasMember implements Backend.
func (b *MemoryBackend) HasMember(_ context.Context, key, member string) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return false, nil
	}
	if e.kind != memSet {
		return false, ErrWrongType
	}
	_, ok := e.set[member]
	return ok, nil
}

// CountMembers implements Backend.
func (b *MemoryBackend) CountMembers(_ context.Context, key string) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return 0, nil
	}
	if e.kind != memSet {
		return 0, ErrWrongType
	}
	return len(e.set), nil
}

// AddMemberIf implements Backend.
func (b *MemoryBackend) AddMemberIf(_ context.Context, guard, set, member string, ttl time.Duration) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.get(guard) == nil {
		return false, nil
	}
	fresh := b.get(set) == nil
	e, err := b.entry(set, memSet)
	if err != nil {
		return false, err
	}
	if e.set == nil {
		e.set = map[string]struct{}{}
	}
	e.set[member] = struct{}{}
	if fresh || e.expires.Before(b.now().Add(ttl)) {
		b.setTTL(e, ttl)
	}
	return true, nil
}

// RemoveLastMember implements Backend.
func (b *MemoryBackend) RemoveLastMember(_ context.Context, set, member string, keys ...string) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(set)
	if e == nil {
		return false, nil
	}
	if e.kind != memSet {
		return false, ErrWrongType
	}
	if _, ok := e.set[member]; !ok {
		return false, nil
	}
	delete(e.set, member)
	if len(e.set) > 0 {
		return false, nil
	}
	delete(b.m, set)
	for _, key := range keys {
		delete(b.m, key)
	}
	return true, nil
}

// SetFields implements Backend.
func (b *MemoryBackend) SetFields(_ context.Context, key string, ttl time.Duration, fields map[string][]byte) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	e, err := b.entry(key, memHash)
	if err != nil {
		return err
	}
	if e.hash == nil {
		e.hash = make(map[string][]byte)
	}
	for k, v := range fields {
		e.hash[k] = slices.Clone(v)
	}
	b.setTTL(e, ttl)
	return nil
}

// Fields implements Backend.
func (b *MemoryBackend) Fields(_ context.Context, key string) (map[string][]byte, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return map[string][]byte{}, nil
	}
	if e.kind != memHash {
		return nil, ErrWrongType
	}
	out := make(map[string][]byte, len(e.hash))
	for k, v := range e.hash {
		out[k] = slices.Clone(v)
	}
	return out, nil
}

// RemoveMembers implements Backend.
func (b *MemoryBackend) RemoveMembers(_ context.Context, key string, members ...string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return nil
	}
	if e.kind != memSet {
		return ErrWrongType
	}
	for _, m := range members {
		delete(e.set, m)
	}
	if len(e.set) == 0 {
		delete(b.m, key)
	}
	return nil
}

// Rename implements Backend.
func (b *MemoryBackend) Rename(_ context.Context, from, to string) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(from)
	if e == nil {
		return false, nil
	}
	delete(b.m, from)
	b.m[to] = e
	return true, nil
}

// MoveMember implements Backend.
func (b *MemoryBackend) MoveMember(_ context.Context, from, to, member string, ttl time.Duration) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	src := b.get(from)
	if src == nil {
		return false, nil
	}
	if src.kind != memSet {
		return false, ErrWrongType
	}
	if _, ok := src.set[member]; !ok {
		return false, nil
	}
	dst, err := b.entry(to, memSet)
	if err != nil {
		return false, err
	}
	if dst.set == nil {
		dst.set = map[string]struct{}{}
	}
	if dst != src {
		delete(src.set, member)
		if len(src.set) == 0 {
			delete(b.m, from)
		}
	}
	dst.set[member] = struct{}{}
	if dst.expires.Before(b.now().Add(ttl)) {
		b.setTTL(dst, ttl)
	}
	return true, nil
}

// DelFields implements Backend.
func (b *MemoryBackend) DelFields(_ context.Context, key string, fields ...string) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return nil
	}
	if e.kind != memHash {
		return ErrWrongType
	}
	for _, f := range fields {
		delete(e.hash, f)
	}
	if len(e.hash) == 0 {
		delete(b.m, key)
	}
	return nil
}

// Expire implements Backend.
func (b *MemoryBackend) Expire(_ context.Context, key string, ttl time.Duration) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if e := b.get(key); e != nil {
		b.setTTL(e, ttl)
	}
	return nil
}

// CompareAndDelete implements Backend.
func (b *MemoryBackend) CompareAndDelete(_ context.Context, key string, value []byte) (bool, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e == nil {
		return false, nil
	}
	if e.kind != memString {
		return false, ErrWrongType
	}
	if !bytes.Equal(e.str, value) {
		return false, nil
	}
	delete(b.m, key)
	return true, nil
}

// SwapAppend implements Backend.
func (b *MemoryBackend) SwapAppend(_ context.Context, key string, old, new []byte, ttl time.Duration, list string, listTTL time.Duration, item []byte) (bool, []byte, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e := b.get(key)
	if e != nil && e.kind != memString {
		return false, nil, ErrWrongType
	}
	if e == nil || !bytes.Equal(e.str, old) {
		if e == nil {
			return false, nil, nil
		}
		return false, slices.Clone(e.str), nil
	}
	l, err := b.entry(list, memList)
	if err != nil {
		return false, nil, err
	}
	l.list = append(l.list, slices.Clone(item))
	b.setTTL(l, listTTL)
	e.str = slices.Clone(new)
	b.setTTL(e, ttl)
	return true, nil, nil
}

// IncrAppend implements Backend.
func (b *MemoryBackend) IncrAppend(_ context.Context, counter, list string, listTTL time.Duration, item []byte) (int64, error) {
	return b.incrAppend(counter, list, listTTL, item, 1, false)
}

// IncrAppendAt implements Backend.
func (b *MemoryBackend) IncrAppendAt(_ context.Context, counter, list string, listTTL time.Duration, item []byte, at int) (int64, error) {
	return b.incrAppend(counter, list, listTTL, item, at, true)
}

// incrAppend implements IncrAppend, and IncrAppendAt, whose counter expires with its list.
func (b *MemoryBackend) incrAppend(counter, list string, listTTL time.Duration, item []byte, at int, expires bool) (int64, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	c := b.get(counter)
	n := int64(0)
	if c != nil {
		if c.kind != memString {
			return 0, ErrWrongType
		}
		v, err := strconv.ParseInt(string(c.str), 10, 64)
		if err != nil {
			return 0, ErrWrongType
		}
		n = v
	}
	l := b.get(list)
	if l != nil && l.kind != memList {
		return 0, ErrWrongType
	}
	value, err := withSeqAt(n+1, item, at)
	if err != nil {
		return 0, err
	}
	if c == nil {
		c = &memEntry{kind: memString}
		b.m[counter] = c
		b.sweep()
	}
	c.str = []byte(strconv.FormatInt(n+1, 10))
	if expires {
		b.setTTL(c, listTTL)
	}
	l, _ = b.entry(list, memList)
	l.list = append(l.list, value)
	b.setTTL(l, listTTL)
	return n + 1, nil
}
