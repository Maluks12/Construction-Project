// Command restorecheck examines a database restored from a snapshot (G38,
// the quarterly restore drill; deploy/RESTORE.md). DATABASE_URL is the
// restored instance's master user. It prints a JSON report with no personal
// data and exits 1 if anything is wrong.
package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stderr, nil)))
	url := os.Getenv("DATABASE_URL")
	if url == "" {
		slog.Error("DATABASE_URL is required: the restored instance's master user")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()

	r, err := Check(ctx, url)
	if err != nil {
		slog.Error("restore check", "error", err)
		os.Exit(1)
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if err := enc.Encode(r); err != nil {
		slog.Error("write report", "error", err)
		os.Exit(1)
	}
	if len(r.Problems) > 0 {
		os.Exit(1)
	}
}
