package main

import (
	"context"
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"construction_db/internal/platform/database"
	"construction_db/internal/platform/dbadmin"
	"construction_db/internal/platform/dbtest"
)

var (
	admin    *pgxpool.Pool
	ownerURL string
)

// Its own Postgres, as a restored RDS instance: the schema's owner is
// siteproof_owner, not a superuser (dbtest/initdb.sh).
func TestMain(m *testing.M) {
	ctx := context.Background()
	app, adm, cleanup, err := dbtest.Start(ctx)
	if err != nil {
		fmt.Println("start database:", err)
		os.Exit(1)
	}
	app.Close()
	admin = adm
	if _, err := admin.Exec(ctx, `ALTER ROLE siteproof_owner PASSWORD 'owner-password-for-tests'`); err != nil {
		fmt.Println("owner password:", err)
		cleanup()
		os.Exit(1)
	}
	u, _ := url.Parse(adm.Config().ConnString())
	u.User = url.UserPassword("siteproof_owner", "owner-password-for-tests")
	ownerURL = u.String()
	code := m.Run()
	cleanup()
	os.Exit(code)
}

func exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := admin.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func check(t *testing.T) *Report {
	t.Helper()
	r, err := Check(context.Background(), ownerURL)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func hasProblem(r *Report, fragment string) bool {
	return slices.ContainsFunc(r.Problems, func(p string) bool { return strings.Contains(p, fragment) })
}

// One test, in order: each step builds on the database the last one left.
func TestCheck(t *testing.T) {
	ctx := context.Background()
	latest, err := dbadmin.Latest()
	if err != nil {
		t.Fatal(err)
	}

	// An empty database is refused; the version table is golang-migrate's,
	// which the test schema wasn't applied through.
	r := check(t)
	for _, tbl := range core {
		if !hasProblem(r, tbl+" is empty") {
			t.Errorf("empty database: problems %v, want %s empty", r.Problems, tbl)
		}
	}
	if r.MigrationVersion != 0 || len(r.Facts) != 1 {
		t.Errorf("version %d, facts %v: want 0 and the snapshot predating %d", r.MigrationVersion, r.Facts, latest)
	}

	// An organisation with a site; the schema at this image's version.
	org, user, site := uuid.NewString(), uuid.NewString(), uuid.NewString()
	exec(t, `INSERT INTO schema_migrations (version, dirty) VALUES ($1, false)`, latest)
	exec(t, `INSERT INTO organisations (id, trading_name, primary_edition, enabled_editions) VALUES ($1, 'Drill Co', 'construction', ARRAY['construction'])`, org)
	exec(t, `INSERT INTO users (id, email, full_name) VALUES ($1, 'drill@restore.test', 'Drill User')`, user)
	exec(t, `INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'owner')`, org, user)
	exec(t, `INSERT INTO sites (id, org_id, regime_id, name) SELECT $1, $2, id, 'Drill site' FROM regulatory_regimes LIMIT 1`, site, org)
	// An access-log row, committed, then its shipment.
	tenant := func(sql string, args ...any) {
		t.Helper()
		tx, err := admin.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		if err := database.SetTenant(ctx, tx, database.Tenant{OrgID: org}); err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
	}
	tenant(`INSERT INTO evidence_access_log (org_id, site_id, user_id, action, result_count) VALUES ($1, $2, $3, 'list', 0)`, org, site, user)
	tenant(`INSERT INTO audit_log_shipments (org_id, table_name, from_xid, to_xid, row_count, batch_sha256, destination)
		SELECT app_org_id(), 'evidence_access_log', w.from_xid, w.to_xid, d.row_count, d.sha256, 'drill'
		FROM audit_ship_window('evidence_access_log', 100) w, audit_ship_digest('evidence_access_log', w.from_xid, w.to_xid) d`)

	r = check(t)
	if len(r.Problems) > 0 || len(r.Facts) > 0 {
		t.Fatalf("a sound restore: problems %v, facts %v", r.Problems, r.Facts)
	}
	if r.MigrationVersion != latest || r.Sites != 1 || r.ChainsIntact != 1 || r.ShipmentsChecked != 1 || r.Tables["organisations"] != 1 {
		t.Errorf("report %+v", r)
	}

	// A head with no entries behind it: the chain is broken.
	exec(t, `INSERT INTO site_chain_heads (site_id, org_id, seq) VALUES ($1, $2, 1)`, site, org)
	if r := check(t); !hasProblem(r, "chain broken (head_mismatch)") || r.ChainsIntact != 0 {
		t.Errorf("forged head: problems %v", r.Problems)
	}
	exec(t, `DELETE FROM site_chain_heads WHERE site_id = $1`, site)

	// A log row changed after it was shipped (its trigger off, as only the
	// owner could): the shipment no longer matches.
	exec(t, `ALTER TABLE evidence_access_log DISABLE TRIGGER evidence_access_log_append_only`)
	exec(t, `UPDATE evidence_access_log SET result_count = 7 WHERE org_id = $1`, org)
	exec(t, `ALTER TABLE evidence_access_log ENABLE TRIGGER evidence_access_log_append_only`)
	if r := check(t); !hasProblem(r, "no longer match") || len(r.ShipmentsBad) != 1 {
		t.Errorf("edited log: problems %v, bad %v", r.Problems, r.ShipmentsBad)
	}

	exec(t, `UPDATE schema_migrations SET dirty = true`)
	if r := check(t); !hasProblem(r, "is dirty") {
		t.Errorf("dirty: problems %v", r.Problems)
	}
}
