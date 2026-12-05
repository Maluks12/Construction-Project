package ratelimit

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	tcredis "github.com/testcontainers/testcontainers-go/modules/redis"
)

const image = "redis:7.4-alpine"

func start(t *testing.T) *Limiter {
	t.Helper()
	ctx := context.Background()
	ctr, err := tcredis.Run(ctx, image)
	if err != nil {
		t.Fatalf("start redis: %v", err)
	}
	t.Cleanup(func() { _ = ctr.Terminate(context.Background()) })
	url, err := ctr.ConnectionString(ctx)
	if err != nil {
		t.Fatal(err)
	}
	l, err := Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

func TestAllow(t *testing.T) {
	ctx := context.Background()
	l := start(t)
	rule := Rule{Name: "t", Limit: 3, Window: 400 * time.Millisecond}

	for i := range 3 {
		if ok, _, err := l.Allow(ctx, rule, "a"); !ok || err != nil {
			t.Fatalf("hit %d: ok %v err %v, want allowed", i+1, ok, err)
		}
	}
	ok, wait, err := l.Allow(ctx, rule, "a")
	if ok || err != nil || wait <= 0 || wait > rule.Window {
		t.Fatalf("hit 4: ok %v wait %v err %v, want refused within the window", ok, wait, err)
	}
	if ok, _, _ := l.Allow(ctx, rule, "b"); !ok {
		t.Error("another key shares a's budget")
	}
	if ok, _, _ := l.Allow(ctx, Rule{Name: "u", Limit: 3, Window: time.Minute}, "a"); !ok {
		t.Error("another rule shares t's budget")
	}

	time.Sleep(wait + 50*time.Millisecond)
	if ok, _, _ := l.Allow(ctx, rule, "a"); !ok {
		t.Error("still refused after the window")
	}
}

func router(l *Limiter, rules map[string][]Rule) *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(l.Middleware(rules))
	r.POST("/limited/:id", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	r.POST("/free", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	return r
}

func post(r http.Handler, path, who string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, nil)
	req.Header.Set("X-Who", who)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

// The rule is looked up by method and pattern, so every id of a route
// shares it; an empty key isn't counted.
func TestMiddleware(t *testing.T) {
	l := start(t)
	byWho := func(c *gin.Context) string { return c.GetHeader("X-Who") }
	r := router(l, map[string][]Rule{"POST /limited/:id": {{Name: "mw", Limit: 2, Window: time.Minute, Key: byWho}}})

	for i, path := range []string{"/limited/1", "/limited/2"} {
		if rec := post(r, path, "x"); rec.Code != http.StatusNoContent {
			t.Fatalf("request %d: %d", i+1, rec.Code)
		}
	}
	rec := post(r, "/limited/3", "x")
	if rec.Code != http.StatusTooManyRequests || rec.Body.String() != `{"error":"`+Text+`"}` {
		t.Fatalf("third: %d %s, want 429", rec.Code, rec.Body)
	}
	if s, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || s < 1 || s > 60 {
		t.Errorf("Retry-After %q, want 1-60 seconds", rec.Header().Get("Retry-After"))
	}
	if rec := post(r, "/free", "x"); rec.Code != http.StatusNoContent {
		t.Errorf("unlisted route: %d", rec.Code)
	}
	for range 3 {
		if rec := post(r, "/limited/1", ""); rec.Code != http.StatusNoContent {
			t.Fatalf("no key: %d, want uncounted", rec.Code)
		}
	}
}

// Redis down: requests pass (D7, fail open). A nil limiter limits nothing.
func TestFailsOpen(t *testing.T) {
	l := start(t)
	l.Close()
	rules := map[string][]Rule{"POST /limited/:id": {{Name: "down", Limit: 1, Window: time.Minute, Key: func(*gin.Context) string { return "k" }}}}
	for _, lim := range []*Limiter{l, nil} {
		r := router(lim, rules)
		for range 3 {
			if rec := post(r, "/limited/1", ""); rec.Code != http.StatusNoContent {
				t.Fatalf("limiter %v: %d, want allowed", lim, rec.Code)
			}
		}
	}
}

func TestSeconds(t *testing.T) {
	for wait, want := range map[time.Duration]int{0: 1, time.Millisecond: 1, time.Second: 1, 1001 * time.Millisecond: 2, 10 * time.Minute: 600} {
		if got := Seconds(wait); got != want {
			t.Errorf("Seconds(%v) = %d, want %d", wait, got, want)
		}
	}
}
