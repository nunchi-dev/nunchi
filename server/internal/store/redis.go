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

func wrongType(err error) error {
	if err != nil && strings.HasPrefix(err.Error(), "WRONGTYPE") {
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

// incrScript increments a counter and sets its TTL only when it was just created, atomically.
var incrScript = redis.NewScript(`
local v = redis.call('INCR', KEYS[1])
if v == 1 and tonumber(ARGV[1]) > 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
return v`)

// Incr implements Backend.
func (b *RedisBackend) Incr(ctx context.Context, key string, ttl time.Duration) (int64, error) {
	v, err := incrScript.Run(ctx, b.c, []string{b.k(key)}, ttl.Milliseconds()).Int64()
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
