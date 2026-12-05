package database_test

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"construction_db/internal/platform/database"
)

// The app's login passes; every login that can get past RLS is refused, each
// for its own reason (the name check alone would refuse them all).
func TestCheckUnprivileged(t *testing.T) {
	ctx := context.Background()
	if err := database.CheckUnprivileged(ctx, pool); err != nil {
		t.Errorf("siteproof_app refused: %v", err)
	}

	// login connects as role with a password, through the admin pool's server.
	login := func(t *testing.T, role string) *pgxpool.Pool {
		t.Helper()
		if _, err := admin.Exec(ctx, `ALTER ROLE `+role+` LOGIN PASSWORD 'probe'`); err != nil {
			t.Fatal(err)
		}
		cfg, err := pgxpool.ParseConfig(admin.Config().ConnString())
		if err != nil {
			t.Fatal(err)
		}
		cfg.ConnConfig.User, cfg.ConnConfig.Password = role, "probe"
		p, err := pgxpool.NewWithConfig(ctx, cfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(p.Close)
		return p
	}
	probe := func(t *testing.T, name, attrs string) string {
		t.Helper()
		if _, err := admin.Exec(ctx, `CREATE ROLE `+name+` `+attrs); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { admin.Exec(context.Background(), `DROP ROLE `+name) })
		return name
	}
	if _, err := admin.Exec(ctx, `DO $$ BEGIN CREATE ROLE rds_superuser NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$`); err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		name, want string
		pool       func(t *testing.T) *pgxpool.Pool
	}{
		{"the superuser", "is a superuser", func(*testing.T) *pgxpool.Pool { return admin }},
		{"BYPASSRLS", "has BYPASSRLS", func(t *testing.T) *pgxpool.Pool {
			return login(t, probe(t, "priv_bypass", "BYPASSRLS"))
		}},
		{"rds_superuser's member", "is a member of rds_superuser", func(t *testing.T) *pgxpool.Pool {
			r := probe(t, "priv_rds", "IN ROLE rds_superuser")
			return login(t, r)
		}},
		{"the schema owner", "can act as the owner of", func(t *testing.T) *pgxpool.Pool {
			return login(t, "siteproof_owner")
		}},
		{"a member of the owner", "can act as the owner of", func(t *testing.T) *pgxpool.Pool {
			return login(t, probe(t, "priv_owner_member", "IN ROLE siteproof_owner"))
		}},
		{"another plain login", "is not siteproof_app", func(t *testing.T) *pgxpool.Pool {
			return login(t, probe(t, "priv_plain", ""))
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			err := database.CheckUnprivileged(ctx, c.pool(t))
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Errorf("%v, want refused: %q", err, c.want)
			}
		})
	}
}
