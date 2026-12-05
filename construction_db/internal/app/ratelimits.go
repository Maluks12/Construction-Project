package app

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"construction_db/internal/core/auth"
	"construction_db/internal/platform/ratelimit"
)

// RateLimits is the rule table (DEPLOY D7), by method and route pattern.
// Per IP is generous because South African carriers put many phones behind
// one address (CGNAT); per account is tight. Uploads and file views share
// one budget per user, sized for a phone emptying a day's offline queue.
func RateLimits(edition, jwtSecret string) map[string][]ratelimit.Rule {
	ip := func(c *gin.Context) string { return c.ClientIP() }
	user := func(c *gin.Context) string { return tokenSubject(c, jwtSecret) }

	loginIP := ratelimit.Rule{Name: "login_ip", Limit: 30, Window: time.Minute, Key: ip}
	account := ratelimit.Rule{Name: "login_account", Limit: 10, Window: 15 * time.Minute, Key: loginAccount}
	signup := ratelimit.Rule{Name: "signup_ip", Limit: 10, Window: time.Hour, Key: ip}
	refresh := ratelimit.Rule{Name: "refresh_ip", Limit: 120, Window: time.Minute, Key: ip}
	invite := ratelimit.Rule{Name: "invite_ip", Limit: 30, Window: 10 * time.Minute, Key: ip}
	files := ratelimit.Rule{Name: "files_user", Limit: 1500, Window: 10 * time.Minute, Key: user}

	t := map[string][]ratelimit.Rule{
		"POST /v1/auth/login":      {loginIP, account},
		"POST /v1/auth/signup":     {signup},
		"POST /v1/auth/refresh":    {refresh},
		"POST /v1/invites/preview": {invite},
		"POST /v1/invites/accept":  {invite},
	}
	for _, route := range []string{
		"PUT /v1/sites/:id/evidence/:evidenceId",
		"POST /v1/sites/:id/evidence/:evidenceId/complete",
		"POST /v1/sites/:id/evidence/:evidenceId/view",
		"PUT /v1/files/:fileId",
		"POST /v1/files/batch",
		"POST /v1/files/:fileId/complete",
		"POST /v1/workers/:workerId/competencies/:recordId/view",
		"POST /v1/workers/:workerId/medicals/:recordId/view",
		"POST /v1/vault/documents/:documentId/versions/:version/view",
		"POST /v1/" + edition + "/sites/:id/safety-file/:documentId/versions/:version/view",
		"POST /v1/" + edition + "/sites/:id/appointments/:appointmentId/view",
	} {
		t[route] = []ratelimit.Rule{files}
	}
	return t
}

// tokenSubject is the user a valid access token names, or "". Only the
// signature and expiry are checked (no database): RequireAuth still decides
// whether the session stands, and a forged token can't spend someone
// else's budget.
func tokenSubject(c *gin.Context, secret string) string {
	token, ok := strings.CutPrefix(c.GetHeader("Authorization"), "Bearer ")
	if !ok || token == "" {
		return ""
	}
	claims, err := auth.ParseAccessToken(token, secret)
	if err != nil {
		return ""
	}
	return claims.Subject
}

// loginAccount is the account a login names, as login looks it up: the
// email lowered, else the mobile. RejectNUL has already read the body
// (bounded at 1 MiB) into memory, so reading it again costs nothing.
func loginAccount(c *gin.Context) string {
	if c.Request.Body == nil {
		return ""
	}
	body, err := io.ReadAll(c.Request.Body)
	c.Request.Body = io.NopCloser(bytes.NewReader(body))
	if err != nil {
		return ""
	}
	var req struct {
		Email  string `json:"email"`
		Mobile string `json:"mobile"`
	}
	if json.Unmarshal(body, &req) != nil {
		return ""
	}
	if e := strings.ToLower(strings.TrimSpace(req.Email)); e != "" {
		return "email:" + e
	}
	if m := strings.TrimSpace(req.Mobile); m != "" {
		return "mobile:" + m
	}
	return ""
}
