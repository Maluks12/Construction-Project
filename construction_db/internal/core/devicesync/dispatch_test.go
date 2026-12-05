package devicesync

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

// A record pushed through sync is served as a sub-request; behind the
// Cloudflare tunnel its client IP must still be the phone's (DEPLOY D8),
// for the access logs and the rate limits.
func TestSubRequestKeepsTheClientIP(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	if err := r.SetTrustedProxies([]string{"192.0.2.1"}); err != nil {
		t.Fatal(err)
	}
	r.RemoteIPHeaders = []string{"CF-Connecting-IP"}
	r.Use(GuardSubRequests())
	var got string
	r.POST("/v1/things", func(c *gin.Context) { got = c.ClientIP(); c.Status(http.StatusNoContent) })

	parent := httptest.NewRequest(http.MethodPost, PushRoute, nil) // peer 192.0.2.1, the trusted proxy
	parent.Header.Set("CF-Connecting-IP", "198.51.100.7")
	parent.Header.Set("X-Forwarded-For", "203.0.113.9")
	out := serve(context.Background(), r, parent, http.MethodPost, "/v1/things", "/v1/things", nil)
	if out.status != http.StatusNoContent {
		t.Fatalf("status %d", out.status)
	}
	if got != "198.51.100.7" {
		t.Errorf("sub-request client IP %q, want the parent's CF-Connecting-IP", got)
	}
}
