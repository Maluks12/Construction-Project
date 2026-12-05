package database_test

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5"

	"construction_db/internal/platform/database"
)

// G37 (000059): the shipping cursor, the batch and the shipment record.

const listRowSQL = `INSERT INTO evidence_access_log (org_id, site_id, user_id, action, result_count) VALUES ($1, $2, $3, 'list', 0)`

// appTx is a transaction as the app, in org.
func appTx(t *testing.T, org string, iso pgx.TxIsoLevel) pgx.Tx {
	t.Helper()
	ctx := context.Background()
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: iso})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { tx.Rollback(context.Background()) })
	if err := database.SetTenant(ctx, tx, database.Tenant{OrgID: org}); err != nil {
		t.Fatal(err)
	}
	return tx
}

// logRows commits n list rows in one transaction and returns its xid.
func logRows(t *testing.T, org, site, user string, n int) string {
	t.Helper()
	ctx := context.Background()
	tx := appTx(t, org, pgx.ReadCommitted)
	for range n {
		must(t, tx, 1, listRowSQL, org, site, user)
	}
	var xid string
	if err := tx.QueryRow(ctx, `SELECT pg_current_xact_id()::text`).Scan(&xid); err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	return xid
}

type window struct {
	from, to *string
	count    int
	sha      []byte
}

// nextWindow reads the window and its digest in one REPEATABLE READ snapshot,
// as the shipper does.
func nextWindow(t *testing.T, org string, rows int) window {
	t.Helper()
	ctx := context.Background()
	tx := appTx(t, org, pgx.RepeatableRead)
	defer tx.Rollback(ctx)
	var w window
	if err := tx.QueryRow(ctx, `SELECT from_xid::text, to_xid::text FROM audit_ship_window('evidence_access_log', $1)`, rows).Scan(&w.from, &w.to); err != nil {
		t.Fatal(err)
	}
	if w.from != nil {
		if err := tx.QueryRow(ctx, `SELECT row_count, sha256 FROM audit_ship_digest('evidence_access_log', $1::xid8, $2::xid8)`, *w.from, *w.to).Scan(&w.count, &w.sha); err != nil {
			t.Fatal(err)
		}
	}
	return w
}

const shipSQL = `INSERT INTO audit_log_shipments (org_id, table_name, from_xid, to_xid, row_count, batch_sha256, destination)
	VALUES ($1, 'evidence_access_log', $2::xid8, $3::xid8, $4, $5, 'test')`

func record(t *testing.T, org string, w window) {
	t.Helper()
	tx := appTx(t, org, pgx.ReadCommitted)
	must(t, tx, 1, shipSQL, org, *w.from, *w.to, w.count, w.sha)
	if err := tx.Commit(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// A row's ship_xid is its own transaction's, whatever the insert says.
func TestAuditShipStamp(t *testing.T) {
	ctx := context.Background()
	org, _, user, site := historyOrg(t)
	tx := appTx(t, org, pgx.ReadCommitted)
	must(t, tx, 1, `INSERT INTO evidence_access_log (org_id, site_id, user_id, action, result_count, ship_xid) VALUES ($1, $2, $3, 'list', 0, '1')`, org, site, user)
	var same bool
	if err := tx.QueryRow(ctx, `SELECT ship_xid = pg_current_xact_id() FROM evidence_access_log WHERE org_id = $1`, org).Scan(&same); err != nil || !same {
		t.Errorf("ship_xid is the transaction's: %v (err %v)", same, err)
	}
}

// A window never splits a transaction's rows, a shipment starts at the cursor,
// and its count and hash must be its rows'.
func TestAuditShipments(t *testing.T) {
	org, _, user, site := historyOrg(t)
	if w := nextWindow(t, org, 2); w.from != nil {
		t.Fatalf("empty log: window %v-%v, want none", *w.from, *w.to)
	}
	logRows(t, org, site, user, 3)
	second := logRows(t, org, site, user, 2)

	w := nextWindow(t, org, 2)
	if w.from == nil || *w.from != "0" || *w.to != second || w.count != 3 {
		t.Fatalf("first window %v-%v with %d rows, want 0-%s with the first transaction's 3", val(w.from), val(w.to), w.count, second)
	}

	tx := appTx(t, org, pgx.ReadCommitted)
	bad := append([]byte{}, w.sha...)
	bad[0] ^= 1
	refused(t, tx, "23514", "does not match its rows (3", shipSQL, org, *w.from, *w.to, 2, w.sha)
	refused(t, tx, "23514", "does not match its rows (3", shipSQL, org, *w.from, *w.to, 3, bad)
	refused(t, tx, "23514", "starts where the last ended (0)", shipSQL, org, "1", *w.to, 3, w.sha)
	refused(t, tx, "23514", "", shipSQL, org, *w.from, *w.from, 3, w.sha) // forward
	tx.Rollback(context.Background())
	record(t, org, w)

	// The cursor moved: the rest, then nothing.
	rest := nextWindow(t, org, 2)
	if rest.from == nil || *rest.from != second || rest.count != 2 {
		t.Fatalf("second window %v-%v with %d rows, want from %s with 2", val(rest.from), val(rest.to), rest.count, second)
	}
	tx = appTx(t, org, pgx.ReadCommitted)
	refused(t, tx, "23505", "audit_log_shipments_once", shipSQL, org, *w.from, *w.to, w.count, w.sha)
	tx.Rollback(context.Background())
	record(t, org, rest)
	if again := nextWindow(t, org, 2); again.from != nil {
		t.Errorf("all shipped, yet a window %v-%v", *again.from, *again.to)
	}

	// Append-only for every role.
	for _, db := range []sqlRunner{pool, admin} {
		tx, err := db.Begin(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if err := database.SetTenant(context.Background(), tx, database.Tenant{OrgID: org}); err != nil {
			t.Fatal(err)
		}
		code := "42501" // the app has no UPDATE or DELETE
		if db == sqlRunner(admin) {
			code = "23514"
		}
		refused(t, tx, code, "", `UPDATE audit_log_shipments SET row_count = 1 WHERE org_id = $1`, org)
		refused(t, tx, code, "", `DELETE FROM audit_log_shipments WHERE org_id = $1`, org)
		refused(t, tx, code, "", `TRUNCATE audit_log_shipments`)
		tx.Rollback(context.Background())
	}
}

// A transaction still open holds the window back, though a later one has
// committed; once it commits, both are shipped (the SYNC D1 bound). A
// shipment can't be recorded past it either.
func TestAuditShipWaitsForSlowCommit(t *testing.T) {
	ctx := context.Background()
	org, _, user, site := historyOrg(t)
	early := logRows(t, org, site, user, 1)

	slow := appTx(t, org, pgx.ReadCommitted)
	must(t, slow, 1, listRowSQL, org, site, user)
	var slowXID string
	if err := slow.QueryRow(ctx, `SELECT pg_current_xact_id()::text`).Scan(&slowXID); err != nil {
		t.Fatal(err)
	}
	logRows(t, org, site, user, 1) // later xid, committed first

	w := nextWindow(t, org, 100)
	if w.from == nil || *w.to != slowXID || w.count != 1 {
		t.Fatalf("window %v-%v with %d rows, want up to the open %s with only the early row (xid %s)", val(w.from), val(w.to), w.count, slowXID, early)
	}
	tx := appTx(t, org, pgx.ReadCommitted)
	refused(t, tx, "23514", "oldest open transaction", shipSQL, org, "0", "999999999", 1, w.sha)
	tx.Rollback(ctx)
	record(t, org, w)
	if none := nextWindow(t, org, 100); none.from != nil {
		t.Fatalf("window %v-%v while the slow transaction is open", *none.from, *none.to)
	}

	if err := slow.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	rest := nextWindow(t, org, 100)
	if rest.from == nil || *rest.from != slowXID || rest.count != 2 {
		t.Fatalf("after the commit: window %v-%v with %d rows, want from %s with both", val(rest.from), val(rest.to), rest.count, slowXID)
	}
	record(t, org, rest)
}

// Two shippers recording the same window at once: neither sees the other's
// uncommitted row, so both pass the cursor check; the unique key makes the
// second wait for the first and then fail.
func TestAuditShipmentRace(t *testing.T) {
	ctx := context.Background()
	org, _, user, site := historyOrg(t)
	logRows(t, org, site, user, 1)
	w := nextWindow(t, org, 100)

	first := appTx(t, org, pgx.ReadCommitted)
	must(t, first, 1, shipSQL, org, *w.from, *w.to, w.count, w.sha)
	done := make(chan error, 1)
	go func() {
		err := database.WithTenant(ctx, pool, database.Tenant{OrgID: org}, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, shipSQL, org, *w.from, *w.to, w.count, w.sha)
			return err
		})
		done <- err
	}()
	waitingOn(t, "INSERT INTO audit_log_shipments")
	if err := first.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-done; pgCode(err) != "23505" {
		t.Errorf("second shipper: %v, want 23505", err)
	}
}

func val(p *string) string {
	if p == nil {
		return "NULL"
	}
	return *p
}
