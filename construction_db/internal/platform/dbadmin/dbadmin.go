// Package dbadmin is what cmd/migrate does as the schema's owner (DEPLOY D2,
// D3): check the server can run the schema (Preflight), apply the embedded
// migrations (Up), and set siteproof_app's login password (SetAppPassword).
// Production runs it as the RDS master user, which is not a superuser.
package dbadmin

import (
	"context"
	"errors"
	"fmt"

	"github.com/golang-migrate/migrate/v4"
	pgxmigrate "github.com/golang-migrate/migrate/v4/database/pgx/v5"
	"github.com/golang-migrate/migrate/v4/source/iofs"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"

	"construction_db/migrations"
)

// Up applies every embedded migration not yet applied and returns the
// schema's version. golang-migrate keeps the same schema_migrations table as
// the migrate CLI used locally, so either can run against the same database.
func Up(ctx context.Context, ownerURL string) (uint, error) {
	m, closeDB, err := open(ownerURL)
	if err != nil {
		return 0, err
	}
	defer closeDB()
	if err := m.Up(); err != nil && !errors.Is(err, migrate.ErrNoChange) {
		return 0, fmt.Errorf("migrate up: %w", err)
	}
	v, dirty, err := m.Version()
	if err != nil {
		return 0, fmt.Errorf("migrate version: %w", err)
	}
	if dirty {
		return v, fmt.Errorf("migrate up: version %d is dirty", v)
	}
	return v, nil
}

// Version is the schema's version, and whether a migration failed part-way.
func Version(ctx context.Context, ownerURL string) (uint, bool, error) {
	m, closeDB, err := open(ownerURL)
	if err != nil {
		return 0, false, err
	}
	defer closeDB()
	v, dirty, err := m.Version()
	if errors.Is(err, migrate.ErrNilVersion) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("migrate version: %w", err)
	}
	return v, dirty, nil
}

// Latest is the highest migration version embedded in this binary.
func Latest() (uint, error) {
	src, err := iofs.New(migrations.FS, ".")
	if err != nil {
		return 0, fmt.Errorf("migrations: %w", err)
	}
	defer src.Close()
	v, err := src.First()
	if err != nil {
		return 0, fmt.Errorf("migrations: %w", err)
	}
	for {
		next, err := src.Next(v)
		if err != nil {
			return v, nil // fs.ErrNotExist: v is the last
		}
		v = next
	}
}

func open(ownerURL string) (*migrate.Migrate, func(), error) {
	cfg, err := pgx.ParseConfig(ownerURL)
	if err != nil {
		return nil, nil, fmt.Errorf("parse database url: %w", err)
	}
	db := stdlib.OpenDB(*cfg)
	drv, err := pgxmigrate.WithInstance(db, &pgxmigrate.Config{})
	if err != nil {
		db.Close()
		return nil, nil, fmt.Errorf("migrate driver: %w", err)
	}
	src, err := iofs.New(migrations.FS, ".")
	if err != nil {
		db.Close()
		return nil, nil, fmt.Errorf("migrations: %w", err)
	}
	m, err := migrate.NewWithInstance("iofs", src, "pgx5", drv)
	if err != nil {
		db.Close()
		return nil, nil, fmt.Errorf("migrate: %w", err)
	}
	return m, func() { _, _ = m.Close() }, nil
}
