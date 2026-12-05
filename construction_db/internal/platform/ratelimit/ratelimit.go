// Package ratelimit counts requests in Redis, a fixed window per rule and key
// (DEPLOY D7). It fails open: with Redis unreachable a request passes and the
// error is logged, so supervisors aren't locked out mid-shift by the cache.
package ratelimit

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
)

// Text is the 429 body's error.
const Text = "too many requests, try again later"

// Rule is a budget: Limit requests per Window for each key Key returns.
// Rules with the same Name share one budget.
type Rule struct {
	Name   string
	Limit  int
	Window time.Duration
	// Key is who the request counts against; "" leaves it uncounted (no
	// valid token, say: auth refuses it anyway).
	Key func(c *gin.Context) string
}

type Limiter struct {
	rdb *redis.Client
}

// Connect opens REDIS_URL and pings it.
func Connect(ctx context.Context, url string) (*Limiter, error) {
	opt, err := redis.ParseURL(url)
	if err != nil {
		return nil, fmt.Errorf("ratelimit: redis url: %w", err)
	}
	rdb := redis.NewClient(opt)
	if err := rdb.Ping(ctx).Err(); err != nil {
		rdb.Close()
		return nil, fmt.Errorf("ratelimit: redis ping: %w", err)
	}
	return &Limiter{rdb: rdb}, nil
}

func (l *Limiter) Close() error { return l.rdb.Close() }

// The window starts at a key's first hit. The PTTL guard re-arms a key that
// somehow lost its expiry, which would otherwise block it for good.
var hit = redis.NewScript(`
local n = redis.call("INCR", KEYS[1])
if n == 1 then redis.call("PEXPIRE", KEYS[1], ARGV[1]) end
local ttl = redis.call("PTTL", KEYS[1])
if ttl < 0 then redis.call("PEXPIRE", KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {n, ttl}`)

// Allow counts one request against rule for key. retryAfter is the rest of
// the window when refused.
func (l *Limiter) Allow(ctx context.Context, rule Rule, key string) (ok bool, retryAfter time.Duration, err error) {
	res, err := hit.Run(ctx, l.rdb, []string{redisKey(rule.Name, key)}, rule.Window.Milliseconds()).Int64Slice()
	if err != nil {
		return true, 0, fmt.Errorf("ratelimit %s: %w", rule.Name, err)
	}
	if len(res) != 2 {
		return true, 0, fmt.Errorf("ratelimit %s: script returned %v", rule.Name, res)
	}
	if res[0] <= int64(rule.Limit) {
		return true, 0, nil
	}
	return false, time.Duration(res[1]) * time.Millisecond, nil
}

// redisKey hashes the key: IPs, emails and mobiles are personal information
// and don't need to sit in Redis in clear.
func redisKey(rule, key string) string {
	sum := sha256.Sum256([]byte(rule + "\x00" + key))
	return "siteproof:rl:" + rule + ":" + hex.EncodeToString(sum[:16])
}

// Middleware applies the rules each route lists, by method and route
// pattern ("POST /v1/auth/login"). Global middleware sees the pattern after
// routing, so a sync sub-request is counted against its own route and a
// refused record gets its own 429. A nil Limiter limits nothing (dev).
func (l *Limiter) Middleware(routes map[string][]Rule) gin.HandlerFunc {
	return func(c *gin.Context) {
		if l == nil {
			c.Next()
			return
		}
		for _, rule := range routes[c.Request.Method+" "+c.FullPath()] {
			key := rule.Key(c)
			if key == "" {
				continue
			}
			ok, wait, err := l.Allow(c.Request.Context(), rule, key)
			if err != nil {
				slog.ErrorContext(c.Request.Context(), "rate limit unavailable; request allowed", "rule", rule.Name, "err", err)
				continue
			}
			if !ok {
				c.Header("Retry-After", strconv.Itoa(Seconds(wait)))
				c.AbortWithStatusJSON(http.StatusTooManyRequests, gin.H{"error": Text})
				return
			}
		}
		c.Next()
	}
}

// Seconds is Retry-After for wait: whole seconds, rounded up, at least 1.
func Seconds(wait time.Duration) int {
	return max(1, int(math.Ceil(wait.Seconds())))
}
