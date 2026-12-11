package store

import (
	"context"
	"errors"
	"strconv"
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
	// IncrBy adds n, which may be negative, to a counter; ttl applies when the counter is created.
	IncrBy(ctx context.Context, key string, n int64, ttl time.Duration) (int64, error)
	// Append adds values to the end of a list and refreshes its TTL.
	Append(ctx context.Context, key string, ttl time.Duration, values ...[]byte) error
	List(ctx context.Context, key string) ([][]byte, error)
	// ListRange returns up to count items of a list, from the index start on, and how many the
	// list has.
	ListRange(ctx context.Context, key string, start, count int) (items [][]byte, length int, err error)
	// AddMembers adds members to a set and refreshes its TTL.
	AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error
	Members(ctx context.Context, key string) ([]string, error)
	// HasMember reports whether a set holds a member.
	HasMember(ctx context.Context, key, member string) (bool, error)
	// CountMembers returns the size of a set.
	CountMembers(ctx context.Context, key string) (int, error)
	// RemoveMembers removes members from a set.
	RemoveMembers(ctx context.Context, key string, members ...string) error
	// AddMemberIf adds member to set, which then lives at least ttl more, only when the key guard
	// exists, in one atomic step, and reports whether it did. guard and set must share a Redis
	// Cluster hash slot.
	AddMemberIf(ctx context.Context, guard, set, member string, ttl time.Duration) (bool, error)
	// RemoveLastMember removes member from set and, when that empties the set, deletes keys, in one
	// atomic step. It reports whether it deleted them. set and keys must share a Redis Cluster hash
	// slot.
	RemoveLastMember(ctx context.Context, set, member string, keys ...string) (bool, error)
	// SetFields sets hash fields and refreshes the hash's TTL.
	SetFields(ctx context.Context, key string, ttl time.Duration, fields map[string][]byte) error
	Fields(ctx context.Context, key string) (map[string][]byte, error)
	// DelFields removes fields from a hash.
	DelFields(ctx context.Context, key string, fields ...string) error
	// Expire sets a key's TTL; it is a no-op for missing keys.
	Expire(ctx context.Context, key string, ttl time.Duration) error
	// Rename gives what key from holds, and its TTL, to key to, in one atomic step, and reports
	// whether there was anything. A store that has no memory left does it all the same. The keys
	// must share a Redis Cluster hash slot.
	Rename(ctx context.Context, from, to string) (bool, error)
	// MoveMember moves member from one set to another, which then lives at least ttl more, and
	// reports whether it was there. A store that has no memory left does it all the same.
	MoveMember(ctx context.Context, from, to, member string, ttl time.Duration) (bool, error)
	// CompareAndDelete deletes key when it holds value, and reports whether it did.
	CompareAndDelete(ctx context.Context, key string, value []byte) (bool, error)
	// SwapAppend, in one atomic step, replaces the value old of key with value new (ttl) and
	// appends item to list (refreshing listTTL), but only when key holds old. Otherwise it changes
	// nothing and returns the value key holds (nil when it is missing). key and list must share a
	// Redis Cluster hash slot.
	SwapAppend(ctx context.Context, key string, old, new []byte, ttl time.Duration, list string, listTTL time.Duration, item []byte) (bool, []byte, error)
	// IncrAppend increments counter and appends item to list (refreshing listTTL) in one atomic
	// step, so that the order of every list it appends to follows the counter. item must be a JSON
	// object with at least one member; the new count is written into it as its first member, "seq".
	// counter and list must share a Redis Cluster hash slot.
	IncrAppend(ctx context.Context, counter, list string, listTTL time.Duration, item []byte) (int64, error)
	// IncrAppendAt is IncrAppend with the count written at byte offset at of item, which follows
	// the opening brace of a non-empty JSON object within it: the count becomes that object's
	// first member, "seq". The counter lives as long as the list (listTTL).
	IncrAppendAt(ctx context.Context, counter, list string, listTTL time.Duration, item []byte, at int) (int64, error)
}

// withSeq writes n into the JSON object item as its first member, "seq".
func withSeq(n int64, item []byte) ([]byte, error) { return withSeqAt(n, item, 1) }

// withSeqAt writes n as the first member, "seq", of the non-empty JSON object whose opening brace
// is at offset at-1 of item.
func withSeqAt(n int64, item []byte, at int) ([]byte, error) {
	if at < 1 || at >= len(item) || item[at-1] != '{' || item[at] == '}' {
		return nil, errors.New("store: IncrAppend needs a non-empty JSON object at the offset")
	}
	out := make([]byte, 0, len(item)+24)
	out = append(out, item[:at]...)
	out = append(out, `"seq":`+strconv.FormatInt(n, 10)+","...)
	return append(out, item[at:]...), nil
}
