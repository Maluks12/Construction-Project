package database

import (
	"context"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
)

// CheckUnprivileged refuses a login that can get past row-level security
// (DEPLOY D2): a superuser, BYPASSRLS, a member of rds_superuser, or a role
// able to act as a table's owner (an owner bypasses RLS that isn't forced,
// 000057). cmd/api and cmd/worker run it in production, where the login must
// be siteproof_app. SET ROLE alone doesn't count: RESET ROLE undoes it.
func CheckUnprivileged(ctx context.Context, pool *pgxpool.Pool) error {
	var (
		user               string
		super, bypass, rds bool
		owns               []string
	)
	err := pool.QueryRow(ctx, `
		SELECT session_user, r.rolsuper, r.rolbypassrls,
		       EXISTS (SELECT 1 FROM pg_roles g
		               WHERE g.rolname = 'rds_superuser' AND pg_has_role(session_user, g.oid, 'MEMBER')),
		       ARRAY(SELECT c.relname::text FROM pg_class c
		             WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
		               AND pg_has_role(session_user, c.relowner, 'MEMBER')
		             ORDER BY 1 LIMIT 5)
		FROM pg_roles r WHERE r.rolname = session_user`).Scan(&user, &super, &bypass, &rds, &owns)
	if err != nil {
		return fmt.Errorf("check database login: %w", err)
	}
	var why []string
	if super {
		why = append(why, "is a superuser")
	}
	if bypass {
		why = append(why, "has BYPASSRLS")
	}
	if rds {
		why = append(why, "is a member of rds_superuser")
	}
	if len(owns) > 0 {
		why = append(why, fmt.Sprintf("can act as the owner of %s", strings.Join(owns, ", ")))
	}
	if user != AppRole {
		why = append(why, "is not "+AppRole)
	}
	if len(why) > 0 {
		return fmt.Errorf("database login %s %s: production logs in as %s, which RLS binds", user, strings.Join(why, ", "), AppRole)
	}
	return nil
}
