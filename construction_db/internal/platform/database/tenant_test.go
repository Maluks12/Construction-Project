package database_test

import (
	"context"
	"errors"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"construction_db/internal/platform/database"
)

// The worker lists every organisation with no tenant set, through a SECURITY
// DEFINER function. Under forced RLS its owner would see none (000057).
func TestWorkerOrgIDs(t *testing.T) {
	seedRLS(t)
	ctx := context.Background()
	var ids []string
	err := database.WithTenant(ctx, pool, database.Tenant{}, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text FROM worker_org_ids() id WHERE id IN ($1, $2) ORDER BY id`, rlsOrgA, rlsOrgB)
		if err != nil {
			return err
		}
		ids, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	if err != nil || !equalStrings(ids, []string{rlsOrgA, rlsOrgB}) {
		t.Fatalf("worker_org_ids: %v, %v; want both seeded orgs", ids, err)
	}
}

// A snapshot transaction must not see a commit made after its first query;
// a plain WithTenant does, which shows the test can tell them apart.
func TestWithTenantSnapshot(t *testing.T) {
	seedRLS(t)
	ctx := context.Background()
	tenant := database.Tenant{OrgID: rlsOrgA}

	countAround := func(t *testing.T, with func(context.Context, *pgxpool.Pool, database.Tenant, func(pgx.Tx) error) error, name string) (before, after int) {
		t.Helper()
		err := with(ctx, pool, tenant, func(tx pgx.Tx) error {
			if err := tx.QueryRow(ctx, `SELECT count(*) FROM site_locations`).Scan(&before); err != nil {
				return err
			}
			// Another connection commits a new row for the same tenant.
			if _, err := admin.Exec(ctx, `INSERT INTO site_locations (org_id, site_id, kind, name) VALUES ($1, $2, 'zone', $3)`, rlsOrgA, rlsSiteA, name); err != nil {
				return err
			}
			return tx.QueryRow(ctx, `SELECT count(*) FROM site_locations`).Scan(&after)
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := admin.Exec(ctx, `DELETE FROM site_locations WHERE name = $1`, name); err != nil {
				t.Errorf("clean up %s: %v", name, err)
			}
		})
		return before, after
	}

	if before, after := countAround(t, database.WithTenantSnapshot, "Snapshot probe"); after != before {
		t.Errorf("snapshot saw %d rows, then %d after another connection committed; want the same", before, after)
	}
	if before, after := countAround(t, database.WithTenant, "Read committed probe"); after != before+1 {
		t.Errorf("WithTenant saw %d rows, then %d; want the new row visible", before, after)
	}

	t.Run("read only", func(t *testing.T) {
		err := database.WithTenantSnapshot(ctx, pool, tenant, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `UPDATE site_locations SET name = name`)
			return err
		})
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "25006" {
			t.Errorf("got %v, want SQLSTATE 25006 (read-only transaction)", err)
		}
	})
}

func TestTenant(t *testing.T) {
	ctx := context.Background()
	orgA, orgB := fresh(), fresh() // committed below

	t.Run("connections run as the app role", func(t *testing.T) {
		var role string
		if err := pool.QueryRow(ctx, `SELECT current_user`).Scan(&role); err != nil {
			t.Fatalf("current_user: %v", err)
		}
		if role != database.AppRole {
			t.Fatalf("current_user = %q, want %q", role, database.AppRole)
		}
	})

	t.Run("tenant is set inside and gone after", func(t *testing.T) {
		err := database.WithTenant(ctx, pool, database.Tenant{OrgID: orgA}, func(tx pgx.Tx) error {
			if got := appOrgID(t, tx); got == nil || *got != orgA {
				t.Errorf("inside: app_org_id() = %v, want %s", got, orgA)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("WithTenant: %v", err)
		}

		// A one-connection pool guarantees the next transaction reuses the same connection.
		single := singleConnPool(t, pool)
		_ = database.WithTenant(ctx, single, database.Tenant{OrgID: orgA}, func(pgx.Tx) error { return nil })
		err = database.WithTenant(ctx, single, database.Tenant{}, func(tx pgx.Tx) error {
			if got := appOrgID(t, tx); got != nil {
				t.Errorf("next transaction: app_org_id() = %s, want NULL", *got)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("WithTenant: %v", err)
		}
	})

	t.Run("RLS isolates orgs", func(t *testing.T) {
		for _, org := range []string{orgA, orgB} {
			err := database.WithTenant(ctx, pool, database.Tenant{OrgID: org}, func(tx pgx.Tx) error {
				if _, err := tx.Exec(ctx, `INSERT INTO organisations (id, trading_name, primary_edition, enabled_editions)
					VALUES ($1, 'RLS Co', 'construction', ARRAY['construction'])`, org); err != nil {
					return err
				}
				_, err := tx.Exec(ctx, `INSERT INTO sites (org_id, regime_id, name)
					SELECT $1, id, 'RLS site' FROM regulatory_regimes LIMIT 1`, org)
				return err
			})
			if err != nil {
				t.Fatalf("seed %s: %v", org, err)
			}
		}

		if n := countSites(t, pool, database.Tenant{}); n != 0 {
			t.Errorf("no tenant: sees %d sites, want 0", n)
		}
		if n := countSites(t, pool, database.Tenant{OrgID: orgA}); n != 1 {
			t.Errorf("tenant A: sees %d sites, want 1", n)
		}

		err := database.WithTenant(ctx, pool, database.Tenant{OrgID: orgA}, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `INSERT INTO sites (org_id, regime_id, name)
				SELECT $1, id, 'Smuggled' FROM regulatory_regimes LIMIT 1`, orgB)
			return err
		})
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.Code != "42501" {
			t.Fatalf("tenant A inserting for B: got %v, want SQLSTATE 42501", err)
		}
	})

	t.Run("an error from fn rolls back and is returned as is", func(t *testing.T) {
		boom := errors.New("boom")
		err := database.WithTenant(ctx, pool, database.Tenant{}, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, `CREATE TEMP TABLE rollback_probe (id int)`); err != nil {
				return err
			}
			return boom
		})
		if err != boom {
			t.Fatalf("err = %v, want boom unwrapped", err)
		}
		var exists bool
		if err := pool.QueryRow(ctx, `SELECT to_regclass('pg_temp.rollback_probe') IS NOT NULL`).Scan(&exists); err != nil {
			t.Fatalf("check: %v", err)
		}
		if exists {
			t.Fatal("rollback_probe exists: the transaction was committed")
		}
	})
}

func countSites(t *testing.T, pool *pgxpool.Pool, tenant database.Tenant) int {
	t.Helper()
	var n int
	err := database.WithTenant(context.Background(), pool, tenant, func(tx pgx.Tx) error {
		return tx.QueryRow(context.Background(), `SELECT count(*) FROM sites`).Scan(&n)
	})
	if err != nil {
		t.Fatalf("count sites: %v", err)
	}
	return n
}

func appOrgID(t *testing.T, tx pgx.Tx) *string {
	t.Helper()
	var id *string
	if err := tx.QueryRow(context.Background(), `SELECT app_org_id()::text`).Scan(&id); err != nil {
		t.Fatalf("app_org_id: %v", err)
	}
	return id
}

func singleConnPool(t *testing.T, pool *pgxpool.Pool) *pgxpool.Pool {
	t.Helper()
	cfg := pool.Config()
	cfg.MaxConns = 1
	single, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatalf("single pool: %v", err)
	}
	t.Cleanup(single.Close)
	return single
}
