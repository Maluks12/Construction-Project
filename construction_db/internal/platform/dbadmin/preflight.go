package dbadmin

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Report is what Preflight found: Facts to read, Problems that stop a deploy.
type Report struct {
	Facts    []string
	Problems []string
}

// Preflight checks, as the migration owner, what the schema needs from a
// server whose owner is not a superuser (RDS; DEPLOY D1, D3). It runs before
// the first migration and on every deploy:
//   - CREATEROLE, to set siteproof_app's password;
//   - CREATE on schema public;
//   - pg_monitor's privileges: sync_epoch() calls pg_control_system() and
//     pg_control_checkpoint(), and sync_oldest_write_age() must see other
//     sessions' open writes in pg_stat_activity, or the pull-lag alarm on
//     /healthz/jobs silently always passes;
//   - no table with FORCE ROW LEVEL SECURITY: forced, RLS binds the owner
//     and every SECURITY DEFINER function sees nothing (000057).
func Preflight(ctx context.Context, ownerURL string) (*Report, error) {
	conn, err := pgx.Connect(ctx, ownerURL)
	if err != nil {
		return nil, fmt.Errorf("preflight: connect: %w", err)
	}
	defer conn.Close(ctx)
	r := &Report{}
	problem := func(format string, a ...any) { r.Problems = append(r.Problems, fmt.Sprintf(format, a...)) }

	var (
		user, dbOwner, version            string
		super, bypass, createRole, create bool
		monitor, tls                      bool
	)
	err = conn.QueryRow(ctx, `
		SELECT current_user, r.rolsuper, r.rolbypassrls, r.rolcreaterole,
		       pg_has_role(current_user, 'pg_read_all_stats', 'USAGE'),
		       has_schema_privilege('public', 'CREATE'),
		       pg_get_userbyid(d.datdba),
		       coalesce((SELECT s.ssl FROM pg_stat_ssl s WHERE s.pid = pg_backend_pid()), false),
		       current_setting('server_version')
		FROM pg_roles r, pg_database d
		WHERE r.rolname = current_user AND d.datname = current_database()`).
		Scan(&user, &super, &bypass, &createRole, &monitor, &create, &dbOwner, &tls, &version)
	if err != nil {
		return nil, fmt.Errorf("preflight: roles: %w", err)
	}
	r.Facts = append(r.Facts,
		fmt.Sprintf("server version %s", version),
		fmt.Sprintf("connected as %s (superuser %v, bypassrls %v, createrole %v, pg_monitor %v); database owner %s; TLS %v",
			user, super, bypass, createRole, monitor, dbOwner, tls))
	if user == AppRole {
		problem("connected as %s: migrations run as the schema's owner, never as the app", AppRole)
	}
	if !super && !createRole {
		problem("%s lacks CREATEROLE: it can't set %s's password", user, AppRole)
	}
	if !create {
		problem("%s can't CREATE in schema public", user)
	}
	// A role always sees its own sessions, so only the privilege can be
	// checked: without pg_read_all_stats the app's open writes show no
	// backend_xid, and the pull-lag alarm always passes.
	if !super && !monitor {
		problem("%s isn't a member of pg_monitor (pg_read_all_stats): sync_oldest_write_age() would not see the app's open writes. GRANT pg_monitor TO %s", user, user)
	}

	var sysID string
	if err := conn.QueryRow(ctx, `SELECT (SELECT system_identifier::text FROM pg_control_system()) || ':' ||
	                                     (SELECT timeline_id::text FROM pg_control_checkpoint())`).Scan(&sysID); err != nil {
		problem("pg_control_system() or pg_control_checkpoint(): %v (sync_epoch() needs both)", err)
	}

	rows, err := conn.Query(ctx, `
		SELECT c.relname FROM pg_class c
		WHERE c.relnamespace = 'public'::regnamespace AND c.relforcerowsecurity ORDER BY 1`)
	if err != nil {
		return nil, fmt.Errorf("preflight: forced tables: %w", err)
	}
	forced, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("preflight: forced tables: %w", err)
	}
	if len(forced) > 0 {
		problem("FORCE ROW LEVEL SECURITY on %v: the owner's SECURITY DEFINER code would see nothing (apply migration 000057)", forced)
	}
	return r, nil
}
