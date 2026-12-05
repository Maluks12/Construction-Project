package app

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	tcredis "github.com/testcontainers/testcontainers-go/modules/redis"

	"construction_db/internal/core/auth"
	"construction_db/internal/platform/ratelimit"
)

// The decided limits (DEPLOY D7), and every route in the table exists: a
// renamed route would otherwise lose its limit without a word.
func TestRateLimitTable(t *testing.T) {
	type budget struct {
		limit  int
		window time.Duration
	}
	want := map[string]budget{
		"login_ip":      {30, time.Minute},
		"login_account": {10, 15 * time.Minute},
		"signup_ip":     {10, time.Hour},
		"refresh_ip":    {120, time.Minute},
		"invite_ip":     {30, 10 * time.Minute},
		"files_user":    {1500, 10 * time.Minute},
	}
	routes := map[string]bool{}
	for _, r := range newRouter(t).Routes() {
		routes[r.Method+" "+r.Path] = true
	}
	seen := map[string]bool{}
	for route, rules := range RateLimits(testEdition.Name(), testSecret) {
		if !routes[route] {
			t.Errorf("%s: no such route", route)
		}
		for _, r := range rules {
			if w, ok := want[r.Name]; !ok || w.limit != r.Limit || w.window != r.Window {
				t.Errorf("%s: rule %s %d per %v, want %v", route, r.Name, r.Limit, r.Window, w)
			}
			seen[r.Name] = true
		}
	}
	for name := range want {
		if !seen[name] {
			t.Errorf("rule %s is on no route", name)
		}
	}
}

func startLimiter(t *testing.T) *ratelimit.Limiter {
	t.Helper()
	ctx := context.Background()
	ctr, err := tcredis.Run(ctx, "redis:7.4-alpine")
	if err != nil {
		t.Fatalf("start redis: %v", err)
	}
	t.Cleanup(func() { _ = ctr.Terminate(context.Background()) })
	url, err := ctr.ConnectionString(ctx)
	if err != nil {
		t.Fatal(err)
	}
	l, err := ratelimit.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

// limitedRouter is behind the tunnel (peer 192.0.2.1 is cloudflared) with the
// real rules and key functions, at the given limits.
func limitedRouter(t *testing.T, l *ratelimit.Limiter, limits map[string]int) http.Handler {
	t.Helper()
	rules := RateLimits(testEdition.Name(), testSecret)
	for route, rs := range rules {
		for i := range rs {
			if n, ok := limits[rs[i].Name]; ok {
				rs[i].Limit = n
			}
		}
		rules[route] = rs
	}
	opts := testHTTP
	opts.TrustedProxies = []string{"192.0.2.1"}
	opts.ClientIPHeader = "CF-Connecting-IP"
	opts.RateLimiter = l
	opts.RateLimits = rules
	r, err := NewRouter(context.Background(), testPool, testSecret, testRegistry, testEdition, testStore, opts)
	if err != nil {
		t.Fatalf("new router: %v", err)
	}
	return r
}

func loginFrom(router http.Handler, email, ip string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/v1/auth/login",
		strings.NewReader(`{"email":"`+email+`","password":"wrong-password"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("CF-Connecting-IP", ip)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

func want429(t *testing.T, rec *httptest.ResponseRecorder, maxWait int) {
	t.Helper()
	if rec.Code != http.StatusTooManyRequests || rec.Body.String() != `{"error":"`+ratelimit.Text+`"}` {
		t.Fatalf("got %d %s, want 429", rec.Code, rec.Body)
	}
	if s, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || s < 1 || s > maxWait {
		t.Errorf("Retry-After %q, want 1-%d seconds", rec.Header().Get("Retry-After"), maxWait)
	}
}

// Login counts per account (whatever the address or case) and per client
// IP, the IP being CF-Connecting-IP from the tunnel.
func TestLoginRateLimits(t *testing.T) {
	router := limitedRouter(t, startLimiter(t), map[string]int{"login_ip": 3, "login_account": 2})
	sfx := uuid.NewString()[:8]
	a := "a-" + sfx + "@ratelimit.test"

	for _, ip := range []string{"198.51.100.1", "198.51.100.2"} {
		wantStatus(t, loginFrom(router, a, ip), http.StatusUnauthorized)
	}
	want429(t, loginFrom(router, strings.ToUpper(a), "198.51.100.3"), 15*60)

	for _, who := range []string{"b", "c", "d"} {
		wantStatus(t, loginFrom(router, who+"-"+sfx+"@ratelimit.test", "198.51.100.4"), http.StatusUnauthorized)
	}
	want429(t, loginFrom(router, "e-"+sfx+"@ratelimit.test", "198.51.100.4"), 60)
	wantStatus(t, loginFrom(router, "e-"+sfx+"@ratelimit.test", "198.51.100.5"), http.StatusUnauthorized)
}

// Uploads and file views share one budget per user. Only a validly signed
// token is counted, so a forged one can't spend someone else's. A pushed
// record counts on its own route and gets its own 429 and retry_after; the
// rest of the batch runs.
func TestFilesRateLimit(t *testing.T) {
	f := newEvidenceFixture(t, "ratelimit")
	router := limitedRouter(t, startLimiter(t), map[string]int{"files_user": 2})
	view := func(token string) *httptest.ResponseRecorder {
		return do(t, router, http.MethodPost, evidencePath(f.siteA, uuid.NewString())+"/view", token, nil)
	}

	ownerID := f.ownerMe.UserID
	forged, err := auth.NewAccessToken(ownerID, f.ownerMe.OrgID, uuid.NewString(), "not-the-secret", time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		wantStatus(t, view(forged), http.StatusUnauthorized)
	}
	wantStatus(t, view(f.owner), http.StatusNotFound)
	wantStatus(t, view(f.owner), http.StatusNotFound)
	want429(t, view(f.owner), 600)
	wantStatus(t, do(t, router, http.MethodPut, "/v1/files/"+uuid.NewString(), f.owner, nil), http.StatusTooManyRequests)
	// Not an upload or a view: no budget.
	wantStatus(t, do(t, router, http.MethodGet, "/v1/sites/"+f.siteA+"/evidence", f.owner, nil), http.StatusOK)

	wantStatus(t, view(f.supervisor), http.StatusNotFound)
	out := push(t, router, f.supervisor,
		rec(http.MethodPut, evidencePath(f.siteA, uuid.NewString()), declareBody("first")),
		rec(http.MethodPut, evidencePath(f.siteA, uuid.NewString()), declareBody("second")),
		rec(http.MethodPut, workerPath(uuid.NewString()), map[string]any{"name": "Thandi Nkosi"}),
	)
	got := statuses(out)
	if len(got) != 3 || got[0] != http.StatusCreated || got[1] != http.StatusTooManyRequests || got[2] != http.StatusCreated {
		t.Fatalf("push statuses %v (bodies %v), want [201 429 201]", got, bodies(out))
	}
	if ra := out.Results[1].RetryAfter; ra == nil || *ra < 1 || *ra > 600 {
		t.Errorf("limited record's retry_after %v, want 1-600", ra)
	}
	if string(out.Results[1].Body) != `{"error":"`+ratelimit.Text+`"}` {
		t.Errorf("limited record's body %s", out.Results[1].Body)
	}
}
