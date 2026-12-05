package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"construction_db/internal/core/auditship"
	"construction_db/internal/platform/database"
)

type fakeSink struct {
	puts [][]string
	fail error
	// during runs inside Put, after the batch was taken (a rival shipper).
	during func()
}

func (s *fakeSink) Put(_ context.Context, stream string, _ time.Time, msgs []string) error {
	if s.fail != nil {
		return s.fail
	}
	if s.during != nil {
		s.during()
	}
	s.puts = append(s.puts, append([]string{stream}, msgs...))
	return nil
}

func (s *fakeSink) Destination(stream string) string { return "fake/" + stream }

// shippedIDs are the row ids in the messages sent, in order.
func (s *fakeSink) shippedIDs(t *testing.T) []string {
	t.Helper()
	var ids []string
	for _, p := range s.puts {
		for _, m := range p[1:] {
			var msg struct {
				Table string `json:"table"`
				Row   struct {
					ID    string `json:"id"`
					OrgID string `json:"org_id"`
				} `json:"row"`
			}
			if err := json.Unmarshal([]byte(m), &msg); err != nil || msg.Table != p[0] {
				t.Fatalf("message %s on stream %s: %v", m, p[0], err)
			}
			ids = append(ids, msg.Row.ID)
		}
	}
	return ids
}

func logIDs(t *testing.T, org string) []string {
	t.Helper()
	rows, err := testAdmin.Query(context.Background(),
		`SELECT id::text FROM evidence_access_log WHERE org_id = $1 ORDER BY ship_xid, id`, org)
	if err != nil {
		t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return ids
}

type shipment struct {
	from, to string
	count    int
	sha      []byte
}

func shipments(t *testing.T, org string) []shipment {
	t.Helper()
	rows, err := testAdmin.Query(context.Background(), `
		SELECT from_xid::text, to_xid::text, row_count, batch_sha256 FROM audit_log_shipments
		WHERE org_id = $1 ORDER BY id`, org)
	if err != nil {
		t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (shipment, error) {
		var s shipment
		return s, r.Scan(&s.from, &s.to, &s.count, &s.sha)
	})
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// G37: every access-log row reaches the sink once, in batches that never
// pass an open transaction; each batch's record matches what was sent; a
// failed send records nothing and is sent again.
func TestAuditShipTablesMatchDatabase(t *testing.T) {
	var got []string
	if err := testPool.QueryRow(context.Background(), `SELECT audit_ship_tables()`).Scan(&got); err != nil {
		t.Fatal(err)
	}
	slices.Sort(got)
	if !slices.Equal(got, auditship.Tables) {
		t.Fatalf("audit_ship_tables() %v, auditship.Tables %v", got, auditship.Tables)
	}
}

func TestAuditShip(t *testing.T) {
	ctx := context.Background()
	f := newEvidenceFixture(t, "auditship")
	list := func() {
		wantStatus(t, do(t, f.router, http.MethodGet, "/v1/sites/"+f.siteA+"/evidence", f.owner, nil), http.StatusOK)
	}
	for range 3 {
		list()
	}
	sink := &fakeSink{}
	s := &auditship.Shipper{Pool: testPool, Sink: sink, OnlyOrgs: []string{f.ownerMe.OrgID}, BatchRows: 2}

	n, err := s.Run(ctx)
	if err != nil || n != 3 || len(sink.puts) != 2 {
		t.Fatalf("first run: %d rows in %d puts, err %v; want 3 in 2", n, len(sink.puts), err)
	}
	if got, want := sink.shippedIDs(t), logIDs(t, f.ownerMe.OrgID); !slices.Equal(got, want) {
		t.Fatalf("shipped %v, want the log %v", got, want)
	}
	recs := shipments(t, f.ownerMe.OrgID)
	if len(recs) != 2 || recs[0].from != "0" || recs[1].from != recs[0].to {
		t.Fatalf("shipments %+v, want two contiguous from 0", recs)
	}
	for i, r := range recs {
		sum := sha256.Sum256([]byte(strings.Join(sink.puts[i][1:], "\n")))
		if r.count != len(sink.puts[i])-1 || !slices.Equal(r.sha, sum[:]) {
			t.Errorf("shipment %d: %d rows, sha %x; sent %d, sha %x", i, r.count, r.sha, len(sink.puts[i])-1, sum)
		}
	}
	if n, err := s.Run(ctx); n != 0 || err != nil || len(sink.puts) != 2 {
		t.Fatalf("nothing new: shipped %d (err %v), puts %d", n, err, len(sink.puts))
	}

	// A failed send records nothing; the next run sends it.
	list()
	sink.fail = errors.New("cloudwatch unreachable")
	if _, err := s.Run(ctx); err == nil || !strings.Contains(err.Error(), "cloudwatch unreachable") {
		t.Fatalf("failing sink: err %v", err)
	}
	if got := len(shipments(t, f.ownerMe.OrgID)); got != 2 {
		t.Fatalf("%d shipments after a failed send, want 2", got)
	}
	sink.fail = nil
	if n, err := s.Run(ctx); n != 1 || err != nil {
		t.Fatalf("after the failure: shipped %d (err %v), want 1", n, err)
	}

	// A transaction still open holds the batch back, though a later one
	// committed; after it commits, both go.
	slow, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer slow.Rollback(ctx)
	if err := database.SetTenant(ctx, slow, database.Tenant{OrgID: f.ownerMe.OrgID, UserID: f.ownerMe.UserID}); err != nil {
		t.Fatal(err)
	}
	if _, err := slow.Exec(ctx, `INSERT INTO evidence_access_log (org_id, site_id, user_id, action, result_count) VALUES ($1, $2, $3, 'list', 0)`,
		f.ownerMe.OrgID, f.siteA, f.ownerMe.UserID); err != nil {
		t.Fatal(err)
	}
	list()
	if n, err := s.Run(ctx); n != 0 || err != nil {
		t.Fatalf("with an older write open: shipped %d (err %v), want 0", n, err)
	}
	if err := slow.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if n, err := s.Run(ctx); n != 2 || err != nil {
		t.Fatalf("after the slow commit: shipped %d (err %v), want 2", n, err)
	}
	if got, want := sink.shippedIDs(t), logIDs(t, f.ownerMe.OrgID); !slices.Equal(got, want) {
		t.Errorf("shipped %v, want every row once %v", got, want)
	}

	// Another shipper records the same window while this one sends it: this
	// one's record fails on the unique key, and the run carries on (at
	// least once: the batch went twice, recorded once).
	list()
	before := len(shipments(t, f.ownerMe.OrgID))
	sink.during = func() {
		sink.during = nil
		err := database.WithTenant(ctx, testPool, database.Tenant{OrgID: f.ownerMe.OrgID}, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, `
				INSERT INTO audit_log_shipments (org_id, table_name, from_xid, to_xid, row_count, batch_sha256, destination)
				SELECT app_org_id(), 'evidence_access_log', w.from_xid, w.to_xid, d.row_count, d.sha256, 'rival'
				FROM audit_ship_window('evidence_access_log', 2) w, audit_ship_digest('evidence_access_log', w.from_xid, w.to_xid) d`)
			return err
		})
		if err != nil {
			t.Errorf("rival shipment: %v", err)
		}
	}
	if n, err := s.Run(ctx); n != 1 || err != nil {
		t.Fatalf("raced by a rival: shipped %d (err %v), want 1 and no error", n, err)
	}
	if got := len(shipments(t, f.ownerMe.OrgID)); got != before+1 {
		t.Errorf("%d shipments, want %d: the rival's only", got, before+1)
	}
}
