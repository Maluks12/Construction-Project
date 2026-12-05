package database_test

import (
	"context"
	"fmt"
	"math/rand/v2"
	"testing"

	"github.com/jackc/pgx/v5"

	"construction_db/internal/platform/database"
)

// users' RLS (000058): visible as yourself or as a member of the tenant
// organisation; created with a tenant; updated only by yourself; never
// deleted. Login and invitations look users up through two SECURITY DEFINER
// functions. Seeded: user A in org A, user B in org B.
func TestUsersRLS(t *testing.T) {
	seedRLS(t)
	ctx := context.Background()

	visible := func(t *testing.T, tenant database.Tenant) []string {
		t.Helper()
		var ids []string
		err := database.WithTenant(ctx, pool, tenant, func(tx pgx.Tx) error {
			rows, err := tx.Query(ctx, `SELECT id::text FROM users WHERE id IN ($1, $2) ORDER BY id`, rlsUserA, rlsUserB)
			if err != nil {
				return err
			}
			ids, err = pgx.CollectRows(rows, pgx.RowTo[string])
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return ids
	}
	for name, c := range map[string]struct {
		tenant database.Tenant
		want   []string
	}{
		"no tenant sees nobody":              {database.Tenant{}, nil},
		"org A sees its member":              {database.Tenant{OrgID: rlsOrgA}, []string{rlsUserA}},
		"a user alone sees themself":         {database.Tenant{UserID: rlsUserB}, []string{rlsUserB}},
		"org A as user B sees both":          {database.Tenant{OrgID: rlsOrgA, UserID: rlsUserB}, []string{rlsUserA, rlsUserB}},
		"org B as user B doesn't see user A": {database.Tenant{OrgID: rlsOrgB, UserID: rlsUserB}, []string{rlsUserB}},
	} {
		t.Run(name, func(t *testing.T) {
			if got := visible(t, c.tenant); !equalStrings(got, c.want) {
				t.Errorf("visible %v, want %v", got, c.want)
			}
		})
	}

	writes := func(t *testing.T, tenant database.Tenant, fn func(pgx.Tx)) {
		t.Helper()
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback(ctx)
		if err := database.SetTenant(ctx, tx, tenant); err != nil {
			t.Fatal(err)
		}
		fn(tx)
	}
	t.Run("an unfiltered update reaches only yourself", func(t *testing.T) {
		writes(t, database.Tenant{OrgID: rlsOrgA, UserID: rlsUserA}, func(tx pgx.Tx) {
			n, err := inSavepoint(ctx, tx, false, `UPDATE users SET updated_at = updated_at`)
			if err != nil || n != 1 {
				t.Errorf("updated %d rows, err %v; want 1 (yourself)", n, err)
			}
		})
	})
	t.Run("a member of your org can't be updated", func(t *testing.T) {
		writes(t, database.Tenant{OrgID: rlsOrgA}, func(tx pgx.Tx) {
			n, err := inSavepoint(ctx, tx, false, `UPDATE users SET updated_at = updated_at WHERE id = $1`, rlsUserA)
			if err != nil || n != 0 {
				t.Errorf("updated %d rows, err %v; want 0", n, err)
			}
		})
	})
	t.Run("no delete", func(t *testing.T) {
		writes(t, database.Tenant{OrgID: rlsOrgA, UserID: rlsUserA}, func(tx pgx.Tx) {
			if _, err := inSavepoint(ctx, tx, false, `DELETE FROM users`); pgCode(err) != "42501" {
				t.Errorf("delete: %v, want 42501", err)
			}
		})
	})
	t.Run("an insert needs a tenant", func(t *testing.T) {
		const insert = `INSERT INTO users (id, email, full_name) VALUES (gen_random_uuid(), 'new-user@rls.test', 'New')`
		writes(t, database.Tenant{}, func(tx pgx.Tx) {
			if _, err := inSavepoint(ctx, tx, false, insert); pgCode(err) != "42501" {
				t.Errorf("insert with no tenant: %v, want 42501", err)
			}
		})
		writes(t, database.Tenant{OrgID: rlsOrgA}, func(tx pgx.Tx) {
			if _, err := inSavepoint(ctx, tx, false, insert); err != nil {
				t.Errorf("insert with a tenant: %v", err)
			}
		})
	})

	t.Run("login_user finds anyone by email, case-insensitive, with no tenant", func(t *testing.T) {
		var id string
		err := database.WithTenant(ctx, pool, database.Tenant{}, func(tx pgx.Tx) error {
			return tx.QueryRow(ctx, `SELECT id::text FROM login_user('RLS-B@rls.test', NULL)`).Scan(&id)
		})
		if err != nil || id != rlsUserB {
			t.Errorf("login_user: %q, %v; want %s", id, err, rlsUserB)
		}
	})
	t.Run("login_user by mobile only when no email is given", func(t *testing.T) {
		id, mobile := fresh(), fmt.Sprintf("+2783%07d", rand.IntN(10_000_000))
		if _, err := admin.Exec(ctx, `INSERT INTO users (id, mobile, full_name) VALUES ($1, $2, 'Mobile user')`, id, mobile); err != nil {
			t.Fatal(err)
		}
		lookup := func(email *string) []string {
			var ids []string
			err := database.WithTenant(ctx, pool, database.Tenant{}, func(tx pgx.Tx) error {
				rows, err := tx.Query(ctx, `SELECT id::text FROM login_user($1, $2)`, email, mobile)
				if err != nil {
					return err
				}
				ids, err = pgx.CollectRows(rows, pgx.RowTo[string])
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
			return ids
		}
		if got := lookup(nil); !equalStrings(got, []string{id}) {
			t.Errorf("by mobile: %v, want %s", got, id)
		}
		nobody := "nobody@rls.test"
		if got := lookup(&nobody); len(got) != 0 {
			t.Errorf("an unknown email with that mobile found %v; the email must decide", got)
		}
	})
	t.Run("user_ids_by_contact reaches another org's user", func(t *testing.T) {
		var byEmail, byMobile *string
		err := database.WithTenant(ctx, pool, database.Tenant{OrgID: rlsOrgA, UserID: rlsUserA}, func(tx pgx.Tx) error {
			return tx.QueryRow(ctx, `SELECT by_email::text, by_mobile::text FROM user_ids_by_contact('rls-b@rls.test', '+27829990001')`).
				Scan(&byEmail, &byMobile)
		})
		if err != nil || byEmail == nil || *byEmail != rlsUserB || byMobile != nil {
			t.Errorf("user_ids_by_contact: %v, %v, %v; want %s and nil", byEmail, byMobile, err, rlsUserB)
		}
	})
	t.Run("the lookups aren't PUBLIC", func(t *testing.T) {
		var public int
		err := admin.QueryRow(ctx, `
			SELECT count(*) FROM pg_proc p, aclexplode(p.proacl) a
			WHERE p.proname IN ('login_user', 'user_ids_by_contact') AND a.grantee = 0`).Scan(&public)
		if err != nil || public != 0 {
			t.Errorf("PUBLIC grants: %d, %v; want 0", public, err)
		}
	})
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
