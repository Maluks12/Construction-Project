// Package auditship copies the append-only logs off the instance (G37,
// DEPLOY D10): the worker's audit_ship job sends each organisation's new
// evidence_access_log, file_access_log and audit_export_downloads rows to
// a Sink (CloudWatch Logs in production) and records each batch in
// audit_log_shipments.
//
// The database decides what a batch is (migration 000059): the window from
// the cursor up to the snapshot's xmin, so a slow commit is never passed,
// and the messages themselves. A shipment is recorded only after the sink
// accepted the batch, and the database refuses a record whose count or hash
// isn't its rows'. Delivery is at least once: a crash between the two sends
// the batch again, and each message carries its row's id.
package auditship

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"construction_db/internal/platform/database"
)

// Tables are the shipped logs, as 000059's audit_ship_tables(); each is
// its own stream.
var Tables = []string{"audit_export_downloads", "evidence_access_log", "file_access_log"}

// Sink receives a batch. Put either takes every message or fails.
type Sink interface {
	Put(ctx context.Context, stream string, at time.Time, messages []string) error
	// Destination names where stream's copy is, for the shipment record.
	Destination(stream string) string
}

type Shipper struct {
	Pool *pgxpool.Pool
	Sink Sink
	// BatchRows is about how many rows go in one batch (default 1000); a
	// transaction's rows are never split, so a batch can hold more.
	BatchRows int
	// MaxBatches bounds one run per organisation and table (default 50); the
	// rest goes next run.
	MaxBatches int
	// OnlyOrgs limits the run to these organisations (tests); nil means all.
	OnlyOrgs []string
}

// Run ships what is due for every organisation and returns the rows sent.
// Without a sink (development without AUDIT_LOG_GROUP) it ships nothing and
// records nothing; production refuses to start without one.
func (s *Shipper) Run(ctx context.Context) (int, error) {
	if s.Sink == nil {
		return 0, nil
	}
	orgs, err := s.orgs(ctx)
	if err != nil {
		return 0, fmt.Errorf("audit ship: %w", err)
	}
	total := 0
	for _, org := range orgs {
		for _, table := range Tables {
			for range s.maxBatches() {
				n, err := s.shipOne(ctx, org, table)
				total += n
				if errors.Is(err, errShippedElsewhere) {
					slog.WarnContext(ctx, "audit ship: another shipper recorded this window first", "org_id", org, "table", table)
					break
				}
				if err != nil {
					return total, fmt.Errorf("audit ship %s for org %s: %w", table, org, err)
				}
				if n == 0 {
					break
				}
			}
		}
	}
	return total, nil
}

var errShippedElsewhere = errors.New("window already recorded")

// shipOne sends the org's next window of table and records it.
func (s *Shipper) shipOne(ctx context.Context, org, table string) (int, error) {
	var from, to *string
	var msgs []string
	tenant := database.Tenant{OrgID: org}
	// Read-only. Every row below the window's xmin bound is final, so any
	// later snapshot sees the same batch, and the record's check recomputes it.
	err := database.WithTenantSnapshot(ctx, s.Pool, tenant, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `SELECT from_xid::text, to_xid::text FROM audit_ship_window($1, $2)`,
			table, s.batchRows()).Scan(&from, &to); err != nil {
			return err
		}
		if from == nil {
			return nil
		}
		rows, err := tx.Query(ctx, `SELECT message FROM audit_ship_batch($1, $2::xid8, $3::xid8)`, table, *from, *to)
		if err != nil {
			return err
		}
		msgs, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	if err != nil || from == nil {
		return 0, err
	}

	if err := s.Sink.Put(ctx, table, time.Now(), msgs); err != nil {
		return 0, fmt.Errorf("send: %w", err)
	}
	sum := sha256.Sum256([]byte(strings.Join(msgs, "\n")))
	err = database.WithTenant(ctx, s.Pool, tenant, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `
			INSERT INTO audit_log_shipments (org_id, table_name, from_xid, to_xid, row_count, batch_sha256, destination)
			VALUES (app_org_id(), $1, $2::xid8, $3::xid8, $4, $5, $6)`,
			table, *from, *to, len(msgs), sum[:], s.Sink.Destination(table))
		return err
	})
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "audit_log_shipments_once" {
		return len(msgs), errShippedElsewhere
	}
	if err != nil {
		return 0, fmt.Errorf("record: %w", err)
	}
	return len(msgs), nil
}

func (s *Shipper) orgs(ctx context.Context) ([]string, error) {
	if s.OnlyOrgs != nil {
		return s.OnlyOrgs, nil
	}
	var out []string
	err := database.WithTenant(ctx, s.Pool, database.Tenant{}, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `SELECT id::text FROM worker_org_ids() id`)
		if err != nil {
			return err
		}
		out, err = pgx.CollectRows(rows, pgx.RowTo[string])
		return err
	})
	return out, err
}

func (s *Shipper) batchRows() int {
	if s.BatchRows > 0 {
		return s.BatchRows
	}
	return 1000
}

func (s *Shipper) maxBatches() int {
	if s.MaxBatches > 0 {
		return s.MaxBatches
	}
	return 50
}
