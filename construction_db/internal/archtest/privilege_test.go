package archtest

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"testing"
)

// Both binaries refuse a privileged database login in production (DEPLOY D2).
// The check itself is tested in internal/platform/database; this keeps the
// calls from disappearing.
func TestProductionChecksTheDatabaseLogin(t *testing.T) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("locate privilege_test.go")
	}
	call := regexp.MustCompile(`if cfg\.Production\(\) \{\s*if err := database\.CheckUnprivileged\(ctx, pool\); err != nil \{\s*slog\.Error\([^)]*\)\s*os\.Exit\(1\)`)
	for _, bin := range []string{"api", "worker"} {
		src, err := os.ReadFile(filepath.Join(filepath.Dir(thisFile), "..", "..", "cmd", bin, "main.go"))
		if err != nil {
			t.Fatal(err)
		}
		if !call.Match(src) {
			t.Errorf("cmd/%s/main.go must exit when database.CheckUnprivileged refuses the login in production", bin)
		}
	}
}
