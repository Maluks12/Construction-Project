// The migration tool (DEPLOY D3), run as the schema's owner, never as the app:
//
//	/migrate preflight   check the server can run the schema (dbadmin.Preflight)
//	/migrate up          apply the embedded migrations, then set siteproof_app's
//	                     password from APP_DB_PASSWORD (required in production)
//	/migrate version     print the schema's version
//
// DATABASE_URL is the owner's. In production deploy/deploy.sh builds it from
// the RDS-managed master secret and passes it to this one container only.
package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/jackc/pgx/v5"

	"construction_db/internal/platform/dbadmin"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, nil)))
	if len(os.Args) != 2 {
		fail("usage: migrate preflight | up | version", nil)
	}
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		fail("DATABASE_URL is required (the schema owner's)", nil)
	}
	production := os.Getenv("APP_ENV") == "production"
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	switch os.Args[1] {
	case "preflight":
		r, err := dbadmin.Preflight(ctx, url)
		if err != nil {
			fail("preflight", err)
		}
		for _, f := range r.Facts {
			slog.Info("preflight", "fact", f)
		}
		for _, p := range r.Problems {
			slog.Error("preflight", "problem", p)
		}
		if len(r.Problems) > 0 {
			os.Exit(1)
		}
		slog.Info("preflight passed")

	case "up":
		password := os.Getenv("APP_DB_PASSWORD")
		if production && password == "" {
			fail("APP_DB_PASSWORD is required in production: the app logs in as siteproof_app", nil)
		}
		v, err := dbadmin.Up(ctx, url)
		if err != nil {
			fail("migrate up", err)
		}
		slog.Info("migrations applied", "version", v)
		if password != "" {
			conn, err := pgx.Connect(ctx, url)
			if err != nil {
				fail("connect", err)
			}
			defer conn.Close(ctx)
			if err := dbadmin.SetAppPassword(ctx, conn, password); err != nil {
				fail("set app password", err)
			}
			slog.Info("app role can log in", "role", dbadmin.AppRole)
		}

	case "version":
		v, dirty, err := dbadmin.Version(ctx, url)
		if err != nil {
			fail("version", err)
		}
		latest, err := dbadmin.Latest()
		if err != nil {
			fail("version", err)
		}
		fmt.Printf("version %d dirty %v (this image's latest: %d)\n", v, dirty, latest)

	default:
		fail("usage: migrate preflight | up | version", nil)
	}
}

func fail(msg string, err error) {
	if err != nil {
		slog.Error(msg, "error", err)
	} else {
		slog.Error(msg)
	}
	os.Exit(1)
}
