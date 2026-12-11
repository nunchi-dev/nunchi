package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"
)

// RedisBackend is a Backend on Redis (or a compatible server). Keys are prefixed so that several
// deployments can share one database.
type RedisBackend struct {
	c      redis.UniversalClient
	prefix string
}

var _ Backend = (*RedisBackend)(nil)

// NewRedisBackend returns a backend that stores keys under prefix (for example "nunchi:").
func NewRedisBackend(client redis.UniversalClient, prefix string) *RedisBackend {
	return &RedisBackend{c: client, prefix: prefix}
}

func (b *RedisBackend) k(key string) string { return b.prefix + key }

// wrongType maps Redis's WRONGTYPE error to ErrWrongType. A command sends it as the start of the
// error; a script that ran the command wraps it in its own message.
func wrongType(err error) error {
	if err != nil && strings.Contains(err.Error(), "WRONGTYPE") {
		return ErrWrongType
	}
	return err
}

// Get implements Backend.
func (b *RedisBackend) Get(ctx context.Context, key string) ([]byte, bool, error) {
	v, err := b.c.Get(ctx, b.k(key)).Bytes()
	if errors.Is(err, redis.Nil) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, wrongType(err)
	}
	return v, true, nil
}

// Set implements Backend.
func (b *RedisBackend) Set(ctx context.Context, key string, value []byte, ttl time.Duration) error {
	return b.c.Set(ctx, b.k(key), value, ttl).Err()
}

// SetNX implements Backend.
func (b *RedisBackend) SetNX(ctx context.Context, key string, value []byte, ttl time.Duration) (bool, error) {
	return b.c.SetNX(ctx, b.k(key), value, ttl).Result()
}

// Del implements Backend.
func (b *RedisBackend) Del(ctx context.Context, keys ...string) error {
	if len(keys) == 0 {
		return nil
	}
	prefixed := make([]string, len(keys))
	for i, k := range keys {
		prefixed[i] = b.k(k)
	}
	return b.c.Del(ctx, prefixed...).Err()
}

// incrScript adds to a counter and sets its TTL only when it was just created, atomically.
var incrScript = redis.NewScript(`
local created = redis.call('EXISTS', KEYS[1]) == 0
local v = redis.call('INCRBY', KEYS[1], ARGV[2])
if created and tonumber(ARGV[1]) > 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return v`)

// Incr implements Backend.
func (b *RedisBackend) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	return b.IncrBy(ctx, key, 1, ttl)
}

// IncrBy implements Backend.
func (b *RedisBackend) IncrBy(ctx context.Context, key string, n int64, ttl time.Duration) (int64, error) {
	v, err := incrScript.Run(ctx, b.c, []string{b.k(key)}, ttl.Milliseconds(), n).Int64()
	return v, wrongType(err)
}

// expireAfter queues a PEXPIRE (or PERSIST for a zero TTL) on the pipeline.
func expireAfter(ctx context.Context, p redis.Pipeliner, key string, ttl time.Duration) {
	if ttl > 0 {
		p.PExpire(ctx, key, ttl)
	} else {
		p.Persist(ctx, key)
	}
}

// Append implements Backend.
func (b *RedisBackend) Append(ctx context.Context, key string, ttl time.Duration, values ...[]byte) error {
	if len(values) == 0 {
		return nil
	}
	args := make([]any, len(values))
	for i, v := range values {
		args[i] = v
	}
	_, err := b.c.TxPipelined(ctx, func(p redis.Pipeliner) error {
		p.RPush(ctx, b.k(key), args...)
		expireAfter(ctx, p, b.k(key), ttl)
		return nil
	})
	return wrongType(err)
}

// List implements Backend.
func (b *RedisBackend) List(ctx context.Context, key string) ([][]byte, error) {
	vals, err := b.c.LRange(ctx, b.k(key), 0, -1).Result()
	if err != nil {
		return nil, wrongType(err)
	}
	out := make([][]byte, len(vals))
	for i, v := range vals {
		out[i] = []byte(v)
	}
	return out, nil
}

// ListRange implements Backend.
func (b *RedisBackend) ListRange(ctx context.Context, key string, start, count int) ([][]byte, int, error) {
	start, count = max(start, 0), max(count, 0)
	var length *redis.IntCmd
	var vals *redis.StringSliceCmd
	_, err := b.c.Pipelined(ctx, func(p redis.Pipeliner) error {
		length = p.LLen(ctx, b.k(key))
		if count > 0 { // LRANGE takes -1, the end of no items from the start, for the last item
			vals = p.LRange(ctx, b.k(key), int64(start), int64(start)+int64(count)-1)
		}
		return nil
	})
	if err != nil {
		return nil, 0, wrongType(err)
	}
	var out [][]byte
	if vals != nil {
		for _, v := range vals.Val() {
			out = append(out, []byte(v))
		}
	}
	return out, int(length.Val()), nil
}

// AddMembers implements Backend.
func (b *RedisBackend) AddMembers(ctx context.Context, key string, ttl time.Duration, members ...string) error {
	if len(members) == 0 {
		return nil
	}
	args := make([]any, len(members))
	for i, m := range members {
		args[i] = m
	}
	_, err := b.c.TxPipelined(ctx, func(p redis.Pipeliner) error {
		p.SAdd(ctx, b.k(key), args...)
		expireAfter(ctx, p, b.k(key), ttl)
		return nil
	})
	return wrongType(err)
}

// Members implements Backend.
func (b *RedisBackend) Members(ctx context.Context, key string) ([]string, error) {
	v, err := b.c.SMembers(ctx, b.k(key)).Result()
	return v, wrongType(err)
}

// HasMember implements Backend.
func (b *RedisBackend) HasMember(ctx context.Context, key, member string) (bool, error) {
	ok, err := b.c.SIsMember(ctx, b.k(key), member).Result()
	return ok, wrongType(err)
}

// CountMembers implements Backend.
func (b *RedisBackend) CountMembers(ctx context.Context, key string) (int, error) {
	n, err := b.c.SCard(ctx, b.k(key)).Result()
	return int(n), wrongType(err)
}

// RemoveMembers implements Backend.
func (b *RedisBackend) RemoveMembers(ctx context.Context, key string, members ...string) error {
	if len(members) == 0 {
		return nil
	}
	args := make([]any, len(members))
	for i, m := range members {
		args[i] = m
	}
	return wrongType(b.c.SRem(ctx, b.k(key), args...).Err())
}

// DelFields implements Backend.
func (b *RedisBackend) DelFields(ctx context.Context, key string, fields ...string) error {
	if len(fields) == 0 {
		return nil
	}
	return wrongType(b.c.HDel(ctx, b.k(key), fields...).Err())
}

// addMemberIfScript: KEYS = guard, set; ARGV = member, ttl ms.
var addMemberIfScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('SADD', KEYS[2], ARGV[1])
if redis.call('PTTL', KEYS[2]) < tonumber(ARGV[2]) then redis.call('PEXPIRE', KEYS[2], ARGV[2]) end
return 1`)

// AddMemberIf implements Backend.
func (b *RedisBackend) AddMemberIf(ctx context.Context, guard, set, member string, ttl time.Duration) (bool, error) {
	n, err := addMemberIfScript.Run(ctx, b.c, []string{b.k(guard), b.k(set)}, member, ttl.Milliseconds()).Int64()
	return n == 1, wrongType(err)
}

// removeLastMemberScript: KEYS = set, the keys to delete; ARGV = member.
var removeLastMemberScript = redis.NewScript(`
if redis.call('SREM', KEYS[1], ARGV[1]) == 0 or redis.call('SCARD', KEYS[1]) > 0 then return 0 end
redis.call('DEL', unpack(KEYS))
return 1`)

// RemoveLastMember implements Backend.
func (b *RedisBackend) RemoveLastMember(ctx context.Context, set, member string, keys ...string) (bool, error) {
	all := []string{b.k(set)}
	for _, key := range keys {
		all = append(all, b.k(key))
	}
	n, err := removeLastMemberScript.Run(ctx, b.c, all, member).Int64()
	return n == 1, wrongType(err)
}

// SetFields implements Backend.
func (b *RedisBackend) SetFields(ctx context.Context, key string, ttl time.Duration, fields map[string][]byte) error {
	if len(fields) == 0 {
		return nil
	}
	args := make([]any, 0, 2*len(fields))
	for k, v := range fields {
		args = append(args, k, v)
	}
	_, err := b.c.TxPipelined(ctx, func(p redis.Pipeliner) error {
		p.HSet(ctx, b.k(key), args...)
		expireAfter(ctx, p, b.k(key), ttl)
		return nil
	})
	return wrongType(err)
}

// Fields implements Backend.
func (b *RedisBackend) Fields(ctx context.Context, key string) (map[string][]byte, error) {
	v, err := b.c.HGetAll(ctx, b.k(key)).Result()
	if err != nil {
		return nil, wrongType(err)
	}
	out := make(map[string][]byte, len(v))
	for k, s := range v {
		out[k] = []byte(s)
	}
	return out, nil
}

// Expire implements Backend.
func (b *RedisBackend) Expire(ctx context.Context, key string, ttl time.Duration) error {
	if ttl > 0 {
		return b.c.PExpire(ctx, b.k(key), ttl).Err()
	}
	return b.c.Persist(ctx, b.k(key)).Err()
}

// renameScript: KEYS = from, to.
var renameScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('RENAME', KEYS[1], KEYS[2])
return 1`)

// Rename implements Backend.
func (b *RedisBackend) Rename(ctx context.Context, from, to string) (bool, error) {
	n, err := renameScript.Run(ctx, b.c, []string{b.k(from), b.k(to)}).Int64()
	return n == 1, err
}

// MoveMember implements Backend.
func (b *RedisBackend) MoveMember(ctx context.Context, from, to, member string, ttl time.Duration) (bool, error) {
	moved, err := b.c.SMove(ctx, b.k(from), b.k(to), member).Result()
	if err != nil || !moved {
		return false, wrongType(err)
	}
	// A key without a TTL has -1 for one, which is less.
	if left, err := b.c.PTTL(ctx, b.k(to)).Result(); err != nil || left >= ttl {
		return true, err
	}
	return true, b.c.PExpire(ctx, b.k(to), ttl).Err()
}

// compareAndDeleteScript deletes KEYS[1] when it holds ARGV[1].
var compareAndDeleteScript = redis.NewScript(`
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0`)

// CompareAndDelete implements Backend.
func (b *RedisBackend) CompareAndDelete(ctx context.Context, key string, value []byte) (bool, error) {
	n, err := compareAndDeleteScript.Run(ctx, b.c, []string{b.k(key)}, value).Int64()
	return n == 1, wrongType(err)
}

// swapAppendScript: KEYS = key, list; ARGV = old, new, ttl ms, list ttl ms, item.
var swapAppendScript = redis.NewScript(`
local v = redis.call('GET', KEYS[1])
if v ~= ARGV[1] then
  if v == false then return {0} end
  return {0, v}
end
redis.call('RPUSH', KEYS[2], ARGV[5])
if tonumber(ARGV[4]) > 0 then redis.call('PEXPIRE', KEYS[2], ARGV[4]) else redis.call('PERSIST', KEYS[2]) end
if tonumber(ARGV[3]) > 0 then redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3]) else redis.call('SET', KEYS[1], ARGV[2]) end
return {1}`)

// SwapAppend implements Backend.
func (b *RedisBackend) SwapAppend(ctx context.Context, key string, old, new []byte, ttl time.Duration, list string, listTTL time.Duration, item []byte) (bool, []byte, error) {
	res, err := swapAppendScript.Run(ctx, b.c, []string{b.k(key), b.k(list)}, old, new, ttl.Milliseconds(), listTTL.Milliseconds(), item).Slice()
	if err != nil {
		return false, nil, wrongType(err)
	}
	if len(res) == 0 {
		return false, nil, errors.New("store: unexpected SwapAppend reply")
	}
	if n, _ := res[0].(int64); n == 1 {
		return true, nil, nil
	}
	if len(res) > 1 {
		if s, ok := res[1].(string); ok {
			return false, []byte(s), nil
		}
	}
	return false, nil, nil
}

// incrAppendScript: KEYS = counter, list; ARGV = list ttl ms, item (a non-empty JSON object).
var incrAppendScript = redis.NewScript(`
local n = redis.call('INCR', KEYS[1])
redis.call('RPUSH', KEYS[2], '{"seq":' .. n .. ',' .. string.sub(ARGV[2], 2))
if tonumber(ARGV[1]) > 0 then redis.call('PEXPIRE', KEYS[2], ARGV[1]) else redis.call('PERSIST', KEYS[2]) end
return n`)

// IncrAppend implements Backend.
func (b *RedisBackend) IncrAppend(ctx context.Context, counter, list string, listTTL time.Duration, item []byte) (int64, error) {
	if _, err := withSeq(0, item); err != nil {
		return 0, err
	}
	n, err := incrAppendScript.Run(ctx, b.c, []string{b.k(counter), b.k(list)}, listTTL.Milliseconds(), item).Int64()
	return n, wrongType(err)
}

// incrAppendAtScript: KEYS = counter, list; ARGV = ttl ms of both, item, offset of the count.
var incrAppendAtScript = redis.NewScript(`
local n = redis.call('INCR', KEYS[1])
local at = tonumber(ARGV[3])
redis.call('RPUSH', KEYS[2], string.sub(ARGV[2], 1, at) .. '"seq":' .. n .. ',' .. string.sub(ARGV[2], at + 1))
for i = 1, 2 do
  if tonumber(ARGV[1]) > 0 then redis.call('PEXPIRE', KEYS[i], ARGV[1]) else redis.call('PERSIST', KEYS[i]) end
end
return n`)

// IncrAppendAt implements Backend.
func (b *RedisBackend) IncrAppendAt(ctx context.Context, counter, list string, listTTL time.Duration, item []byte, at int) (int64, error) {
	if _, err := withSeqAt(0, item, at); err != nil {
		return 0, err
	}
	n, err := incrAppendAtScript.Run(ctx, b.c, []string{b.k(counter), b.k(list)}, listTTL.Milliseconds(), item, at).Int64()
	return n, wrongType(err)
}
