package config

import (
	"strings"
	"testing"
)

const prodDB = "postgres://siteproof_app:pw@db.example:5432/siteproof?sslmode=verify-full&sslrootcert=/etc/ssl/rds/global-bundle.pem"

// APP_ENV=production refuses what is only safe on a laptop (DEPLOY D9).
func TestProductionAPI(t *testing.T) {
	ok := func() Config {
		c := valid()
		c.Env = EnvProduction
		c.DatabaseURL = prodDB
		c.RedisURL = "redis://redis:6379/0"
		c.TrustedProxies = []string{"192.168.240.2"}
		c.ClientIPHeader = "CF-Connecting-IP"
		return c
	}
	if c := ok(); c.validate() != nil {
		t.Fatalf("a production config: %v", c.validate())
	}
	for name, tc := range map[string]struct {
		change func(*Config)
		want   string
	}{
		"sslmode=require":        {func(c *Config) { c.DatabaseURL = strings.Replace(prodDB, "verify-full", "require", 1) }, "sslmode=verify-full"},
		"no sslrootcert":         {func(c *Config) { c.DatabaseURL = strings.Split(prodDB, "&")[0] }, "sslrootcert"},
		"a key=value DSN":        {func(c *Config) { c.DatabaseURL = "host=db sslmode=verify-full" }, "postgres:// URL"},
		"no Redis":               {func(c *Config) { c.RedisURL = "" }, "REDIS_URL is required"},
		"no trusted proxy":       {func(c *Config) { c.TrustedProxies, c.ClientIPHeader = nil, "" }, "TRUSTED_PROXIES and CLIENT_IP_HEADER"},
		"no client IP header":    {func(c *Config) { c.ClientIPHeader = "" }, "TRUSTED_PROXIES and CLIENT_IP_HEADER"},
		"a header with no proxy": {func(c *Config) { c.TrustedProxies = nil }, "TRUSTED_PROXIES is empty"},
		"an unknown APP_ENV":     {func(c *Config) { c.Env = "prod" }, "APP_ENV must be"},
	} {
		t.Run(name, func(t *testing.T) {
			c := ok()
			tc.change(&c)
			if err := c.validate(); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("err %v, want %q", err, tc.want)
			}
		})
	}

	t.Run("development allows all of it", func(t *testing.T) {
		c := valid()
		if err := c.validate(); err != nil || c.Env != EnvDevelopment {
			t.Errorf("err %v, env %q", err, c.Env)
		}
	})
}

func TestProductionWorker(t *testing.T) {
	set := func(t *testing.T, mode, smtp, group, db string) {
		t.Setenv("APP_ENV", EnvProduction)
		t.Setenv("DATABASE_URL", db)
		t.Setenv("REDIS_URL", "redis://redis:6379/0")
		t.Setenv("S3_BUCKET", "evidence")
		t.Setenv("S3_EXPORT_BUCKET", "exports")
		t.Setenv("SMTP_URL", smtp)
		t.Setenv("EMAIL_MODE", mode)
		t.Setenv("AUDIT_LOG_GROUP", group)
	}
	const smtp, group = "smtp://u:p@mail:587?from=noreply@example.test", "/siteproof/prod/audit"

	set(t, "", smtp, group, prodDB)
	if w, err := LoadWorker(); err != nil || !w.Production() {
		t.Fatalf("a production worker: %v", err)
	}
	for name, tc := range map[string]struct{ mode, smtp, group, db, want string }{
		"EMAIL_MODE=log (d-smtp)": {"log", "", group, prodDB, "EMAIL_MODE=log is refused in production"},
		"no audit log group":      {"", smtp, "", prodDB, "AUDIT_LOG_GROUP is required"},
		"sslmode=disable":         {"", smtp, group, "postgres://x@db/siteproof?sslmode=disable", "sslmode=verify-full"},
	} {
		t.Run(name, func(t *testing.T) {
			set(t, tc.mode, tc.smtp, tc.group, tc.db)
			if _, err := LoadWorker(); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Errorf("err %v, want %q", err, tc.want)
			}
		})
	}
	t.Run("development may log emails", func(t *testing.T) {
		set(t, "log", "", "", "postgres://x")
		t.Setenv("APP_ENV", "")
		if w, err := LoadWorker(); err != nil || w.EmailMode != EmailLog {
			t.Errorf("err %v", err)
		}
	})
}
