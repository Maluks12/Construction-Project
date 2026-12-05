package dbadmin

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"construction_db/internal/platform/dbtest"
)

// Its own Postgres: these tests change siteproof_app's password and create
// databases. The schema's owner is siteproof_owner, NOSUPERUSER CREATEROLE
// with pg_monitor, as the RDS master user (dbtest/initdb.sh).
var (
	admin    *pgxpool.Pool
	adminURL string
)

const ownerPassword = "owner-password-for-tests"

func TestMain(m *testing.M) {
	ctx := context.Background()
	app, adm, cleanup, err := dbtest.Start(ctx)
	if err != nil {
		fmt.Println("start database:", err)
		os.Exit(1)
	}
	app.Close()
	admin, adminURL = adm, adm.Config().ConnString()
	if _, err := admin.Exec(ctx, `ALTER ROLE siteproof_owner PASSWORD '`+ownerPassword+`'`); err != nil {
		fmt.Println("owner password:", err)
		cleanup()
		os.Exit(1)
	}
	code := m.Run()
	cleanup()
	os.Exit(code)
}

// as is the admin URL with another login and, if db isn't empty, database.
func as(t *testing.T, user, password, db string) string {
	t.Helper()
	u, err := url.Parse(adminURL)
	if err != nil {
		t.Fatal(err)
	}
	u.User = url.UserPassword(user, password)
	if db != "" {
		u.Path = "/" + db
	}
	return u.String()
}

func canLogIn(ctx context.Context, url string) error {
	c, err := pgx.Connect(ctx, url)
	if err != nil {
		return err
	}
	return c.Close(ctx)
}

// The verifier is the server's own format: Postgres accepts it as a stored
// password and then authenticates the plaintext against it (SCRAM).
func TestSetAppPassword(t *testing.T) {
	ctx := context.Background()
	password := strings.Repeat("Ab3_", 9)
	owner, err := pgx.Connect(ctx, as(t, "siteproof_owner", ownerPassword, ""))
	if err != nil {
		t.Fatal(err)
	}
	defer owner.Close(ctx)
	if err := SetAppPassword(ctx, owner, password); err != nil {
		t.Fatal(err)
	}

	if err := canLogIn(ctx, as(t, AppRole, password, "")); err != nil {
		t.Errorf("log in with the new password: %v", err)
	}
	if err := canLogIn(ctx, as(t, AppRole, dbtest.AppPassword, "")); err == nil {
		t.Error("the old password still logs in")
	}
	var stored string
	if err := admin.QueryRow(ctx, `SELECT rolpassword FROM pg_authid WHERE rolname = $1`, AppRole).Scan(&stored); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(stored, "SCRAM-SHA-256$4096:") || strings.Contains(stored, password) {
		t.Errorf("stored %q: want a SCRAM verifier, never the password", stored)
	}

	for _, bad := range []string{"short", strings.Repeat("a", 31), strings.Repeat("a", 31) + " ", strings.Repeat("é", 32)} {
		if err := SetAppPassword(ctx, owner, bad); err == nil {
			t.Errorf("SetAppPassword(%q) accepted", bad)
		}
	}
}

// RFC 7677's test vector (user "user", password "pencil"), as PostgreSQL
// stores it: StoredKey and ServerKey from the salt and 4096 iterations.
func TestScramVerifierVector(t *testing.T) {
	salt, _ := base64.StdEncoding.DecodeString("W22ZaJ0SNY7soEsUEjb6gQ==")
	got, err := scramVerifier("pencil", salt, 4096)
	if err != nil {
		t.Fatal(err)
	}
	const want = "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU="
	if got != want {
		t.Errorf("verifier\n got %s\nwant %s", got, want)
	}
}

func TestPreflight(t *testing.T) {
	ctx := context.Background()
	owner := as(t, "siteproof_owner", ownerPassword, "")

	r, err := Preflight(ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Problems) > 0 {
		t.Errorf("problems as the RDS-like owner: %v", r.Problems)
	}

	t.Run("a forced table", func(t *testing.T) {
		if _, err := admin.Exec(ctx, `ALTER TABLE sites FORCE ROW LEVEL SECURITY`); err != nil {
			t.Fatal(err)
		}
		defer admin.Exec(ctx, `ALTER TABLE sites NO FORCE ROW LEVEL SECURITY`)
		r, err := Preflight(ctx, owner)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(r.Problems, func(p string) bool { return strings.Contains(p, "FORCE ROW LEVEL SECURITY on [sites]") }) {
			t.Errorf("problems %v: want the forced table", r.Problems)
		}
	})

	t.Run("an owner without pg_monitor", func(t *testing.T) {
		if _, err := admin.Exec(ctx, `REVOKE pg_monitor FROM siteproof_owner`); err != nil {
			t.Fatal(err)
		}
		defer admin.Exec(ctx, `GRANT pg_monitor TO siteproof_owner`)
		r, err := Preflight(ctx, owner)
		if err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"isn't a member of pg_monitor"} {
			if !slices.ContainsFunc(r.Problems, func(p string) bool { return strings.Contains(p, want) }) {
				t.Errorf("problems %v: want %q", r.Problems, want)
			}
		}
	})

	t.Run("the app role", func(t *testing.T) {
		password := strings.Repeat("Cd4_", 9)
		if _, err := admin.Exec(ctx, `ALTER ROLE siteproof_app PASSWORD '`+password+`'`); err != nil {
			t.Fatal(err)
		}
		r, err := Preflight(ctx, as(t, AppRole, password, ""))
		if err != nil {
			t.Fatal(err)
		}
		if !slices.ContainsFunc(r.Problems, func(p string) bool { return strings.Contains(p, "never as the app") }) {
			t.Errorf("problems %v: want the app role refused", r.Problems)
		}
	})
}

// Up applies every embedded migration, as the non-superuser owner, to an
// empty database (as on a fresh RDS instance), and a second Up changes nothing.
func TestUpOnAnEmptyDatabase(t *testing.T) {
	ctx := context.Background()
	if _, err := admin.Exec(ctx, `CREATE DATABASE migrate_fresh OWNER siteproof_owner`); err != nil {
		t.Fatal(err)
	}
	owner := as(t, "siteproof_owner", ownerPassword, "migrate_fresh")

	latest, err := Latest()
	if err != nil {
		t.Fatal(err)
	}
	files, err := filepath.Glob(filepath.Join("..", "..", "..", "migrations", "*.up.sql"))
	if err != nil || len(files) == 0 {
		t.Fatalf("migration files: %v %v", files, err)
	}
	var want uint
	if _, err := fmt.Sscanf(filepath.Base(files[len(files)-1]), "%d_", &want); err != nil || latest != want {
		t.Fatalf("embedded latest %d, newest file %s", latest, files[len(files)-1])
	}

	for range 2 {
		v, err := Up(ctx, owner)
		if err != nil {
			t.Fatal(err)
		}
		if v != latest {
			t.Errorf("version %d after up, want %d", v, latest)
		}
	}
	v, dirty, err := Version(ctx, owner)
	if err != nil || v != latest || dirty {
		t.Errorf("version %d dirty %v err %v", v, dirty, err)
	}

	var forced int
	conn, err := pgx.Connect(ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if err := conn.QueryRow(ctx, `SELECT count(*) FROM pg_class WHERE relforcerowsecurity`).Scan(&forced); err != nil || forced != 0 {
		t.Errorf("%d forced tables after up (err %v), want 0", forced, err)
	}
}
