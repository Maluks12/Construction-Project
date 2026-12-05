package main

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"construction_db/internal/core/evidence"
	"construction_db/internal/platform/database"
	"construction_db/internal/platform/dbadmin"
)

// Report is what the drill records: counts, ids and verdicts, never a name,
// an email or a record's contents (it lands in a GitHub run summary).
type Report struct {
	MigrationVersion uint             `json:"migration_version"`
	LatestMigration  uint             `json:"latest_migration"`
	Tables           map[string]int64 `json:"tables"`
	Sites            int              `json:"sites"`
	ChainsIntact     int              `json:"chains_intact"`
	ChainEntries     int64            `json:"chain_entries"`
	ChainBreaks      []SiteBreak      `json:"chain_breaks"`
	ShipmentsChecked int              `json:"shipments_checked"`
	ShipmentsBad     []int64          `json:"shipments_bad"`
	Facts            []string         `json:"facts"`
	Problems         []string         `json:"problems"`
}

type SiteBreak struct {
	SiteID string               `json:"site_id"`
	Break  *evidence.ChainBreak `json:"break"`
}

// The tables a restored production database can't be without.
var core = []string{"organisations", "users", "org_members", "sites"}

// end is "as of" for the chain walk: after everything, so every entry is
// walked and compared with the stored head.
var end = time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)

// Check examines a restored database as its owner (the RDS master user,
// which RLS doesn't bind): the schema version, every table's row count,
// every site's evidence chain (CHAIN.md's walk, as the audit pack does it)
// and every recorded audit-log shipment against its rows (000059).
func Check(ctx context.Context, ownerURL string) (*Report, error) {
	r := &Report{Tables: map[string]int64{}, ChainBreaks: []SiteBreak{}, ShipmentsBad: []int64{}, Facts: []string{}, Problems: []string{}}
	problem := func(format string, a ...any) { r.Problems = append(r.Problems, fmt.Sprintf(format, a...)) }

	v, dirty, err := dbadmin.Version(ctx, ownerURL)
	if err != nil {
		return nil, err
	}
	latest, err := dbadmin.Latest()
	if err != nil {
		return nil, err
	}
	r.MigrationVersion, r.LatestMigration = v, latest
	switch {
	case dirty:
		problem("migration %d is dirty: it failed part way before the snapshot", v)
	case v > latest:
		problem("migration %d is newer than this image's %d", v, latest)
	case v < latest:
		r.Facts = append(r.Facts, fmt.Sprintf("the snapshot predates migration %d (it has %d)", latest, v))
	}

	conn, err := pgx.Connect(ctx, ownerURL)
	if err != nil {
		return nil, fmt.Errorf("restore check: connect: %w", err)
	}
	defer conn.Close(ctx)
	// One read-only snapshot for everything below.
	tx, err := conn.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("restore check: %w", err)
	}
	defer tx.Rollback(ctx)

	if err := countTables(ctx, tx, r); err != nil {
		return nil, err
	}
	for _, t := range core {
		if r.Tables[t] == 0 {
			problem("%s is empty", t)
		}
	}
	if err := walkChains(ctx, tx, r); err != nil {
		return nil, err
	}
	for _, b := range r.ChainBreaks {
		problem("site %s: chain broken (%s)", b.SiteID, b.Break.Reason)
	}
	if err := checkShipments(ctx, tx, r); err != nil {
		return nil, err
	}
	if len(r.ShipmentsBad) > 0 {
		problem("audit log shipments %v no longer match their rows", r.ShipmentsBad)
	}
	return r, nil
}

func countTables(ctx context.Context, tx pgx.Tx, r *Report) error {
	rows, err := tx.Query(ctx, `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)
	if err != nil {
		return fmt.Errorf("restore check: tables: %w", err)
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return fmt.Errorf("restore check: tables: %w", err)
	}
	for _, name := range names {
		var n int64
		if err := tx.QueryRow(ctx, fmt.Sprintf(`SELECT count(*) FROM %s`, pgx.Identifier{name}.Sanitize())).Scan(&n); err != nil {
			return fmt.Errorf("restore check: count %s: %w", name, err)
		}
		r.Tables[name] = n
	}
	return nil
}

func walkChains(ctx context.Context, tx pgx.Tx, r *Report) error {
	rows, err := tx.Query(ctx, `SELECT org_id::text, id::text FROM sites ORDER BY id`)
	if err != nil {
		return fmt.Errorf("restore check: sites: %w", err)
	}
	type site struct{ org, id string }
	sites, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (site, error) {
		var s site
		return s, row.Scan(&s.org, &s.id)
	})
	if err != nil {
		return fmt.Errorf("restore check: sites: %w", err)
	}
	r.Sites = len(sites)
	for _, s := range sites {
		v, err := evidence.VerifyChainAsOf(ctx, tx, s.org, s.id, end, func(evidence.ChainRecord) error { return nil })
		if err != nil {
			return fmt.Errorf("restore check: site %s: %w", s.id, err)
		}
		r.ChainEntries += v.Length
		if v.Intact {
			r.ChainsIntact++
		} else {
			r.ChainBreaks = append(r.ChainBreaks, SiteBreak{SiteID: s.id, Break: v.FirstBreak})
		}
	}
	return nil
}

func checkShipments(ctx context.Context, tx pgx.Tx, r *Report) error {
	rows, err := tx.Query(ctx, `SELECT id, org_id::text FROM audit_log_shipments ORDER BY id`)
	if err != nil {
		return fmt.Errorf("restore check: shipments: %w", err)
	}
	type ship struct {
		id  int64
		org string
	}
	ships, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ship, error) {
		var s ship
		return s, row.Scan(&s.id, &s.org)
	})
	if err != nil {
		return fmt.Errorf("restore check: shipments: %w", err)
	}
	for _, s := range ships {
		// audit_ship_digest reads the tenant's rows.
		if err := database.SetTenant(ctx, tx, database.Tenant{OrgID: s.org}); err != nil {
			return fmt.Errorf("restore check: %w", err)
		}
		var ok bool
		err := tx.QueryRow(ctx, `
			SELECT d.row_count = s.row_count AND d.sha256 = s.batch_sha256
			FROM audit_log_shipments s, audit_ship_digest(s.table_name, s.from_xid, s.to_xid) d
			WHERE s.id = $1`, s.id).Scan(&ok)
		if err != nil {
			return fmt.Errorf("restore check: shipment %d: %w", s.id, err)
		}
		r.ShipmentsChecked++
		if !ok {
			r.ShipmentsBad = append(r.ShipmentsBad, s.id)
		}
	}
	return nil
}
