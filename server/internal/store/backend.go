// Package store keeps the capture server's correlation state: sessions and their page nonces,
// accepted payloads (idempotency), connections with their raw captures, probe observations,
// collection plans and per-browser collection state, and rate-limit counters. Content (raw
// captures, payload chunks, client blobs, bundle manifests) lives in a content-addressed Blobs
// store; the correlation state only holds SHA-256 references.
//
// Store holds all logic once, on top of a small key-value Backend with two implementations:
// NewMemoryBackend (single process, tests and labs) and NewRedisBackend (shared, production; plan
// §6.1). The Recorder interface is the extension point for probe modules (track W4).
package store

import (
	"context"
	"errors"
	"time"
)

// ErrWrongType reports an operation on a key that holds another kind of value.
var ErrWrongType = errors.New("store: operation against a key holding the wrong kind of value")

// Backend is the key-value persistence under Store. Every write takes the key's time to live; a
// zero TTL means no expiry. Lists keep insertion order; sets and hashes are unordered.
type Backend interface {
	Get(ctx context.Context, key string) ([]byte, bool, error)
	Set(ctx context.Context, key string, value []byte, ttl time.Duration) error
	// SetNX sets key only when it does not exist and reports whether it did so.
	SetNX(ctx context.Context, key string, value []byte, ttl time.Duration) (bool, error)
	Del(ctx context.Context, keys ...string) error
	// Incr increments a counter; ttl applies when the counter is created.
	Incr(ctx context.Context, key string, ttl time.Duration) (int64, error)
	// Append adds values to the end of a list and refreshes its TTL.
	Append(ctx context.Context, key string, ttl time.Duration, values ...[]byte) error
	List(ctx context.Context, key string) ([][]byte, error)
	// AddMembers adds members to a set and refreshes its TTL.
	AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error
	Members(ctx context.Context, key string) ([]string, error)
	// SetFields sets hash fields and refreshes the hash's TTL.
	SetFields(ctx context.Context, key string, ttl time.Duration, fields map[string][]byte) error
	Fields(ctx context.Context, key string) (map[string][]byte, error)
	// Expire sets a key's TTL; it is a no-op for missing keys.
	Expire(ctx context.Context, key string, ttl time.Duration) error
}
