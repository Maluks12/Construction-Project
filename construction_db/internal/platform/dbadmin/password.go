package dbadmin

import (
	"context"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// AppRole is the role the API and worker log in as (migration 000008).
const AppRole = "siteproof_app"

// MinPasswordLength: generated passwords only (openssl rand -base64 33 gives 44).
const MinPasswordLength = 32

// scramIterations is PostgreSQL's default (scram_iterations).
const scramIterations = 4096

type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// SetAppPassword lets siteproof_app log in with password (DEPLOY D2). The
// server receives a SCRAM-SHA-256 verifier computed here, never the password,
// so a statement log (log_statement = ddl) can't record it. Idempotent: run
// on every deploy, so changing the SSM parameter and redeploying rotates it.
func SetAppPassword(ctx context.Context, db execer, password string) error {
	if err := checkPassword(password); err != nil {
		return err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return fmt.Errorf("app password: %w", err)
	}
	verifier, err := scramVerifier(password, salt, scramIterations)
	if err != nil {
		return fmt.Errorf("app password: %w", err)
	}
	// format() quotes the identifier and the literal; ALTER ROLE takes no
	// bind parameters.
	var stmt string
	if err := db.QueryRow(ctx, `SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text)`,
		AppRole, verifier).Scan(&stmt); err != nil {
		return fmt.Errorf("app password: %w", err)
	}
	if _, err := db.Exec(ctx, stmt); err != nil {
		return fmt.Errorf("app password: %w", err)
	}
	return nil
}

// checkPassword: long enough, and printable ASCII, which SASLprep leaves as
// it is. Otherwise the server would normalise the password a client sends
// and it would no longer match the verifier computed from the raw bytes.
func checkPassword(p string) error {
	if len(p) < MinPasswordLength {
		return fmt.Errorf("APP_DB_PASSWORD must be at least %d characters", MinPasswordLength)
	}
	for _, r := range p {
		if r < 0x21 || r > 0x7e {
			return errors.New("APP_DB_PASSWORD must be printable ASCII without spaces")
		}
	}
	return nil
}

// scramVerifier is the value PostgreSQL stores for a SCRAM-SHA-256 password
// (RFC 5802 and RFC 7677; PostgreSQL's scram_build_secret):
// SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey>.
func scramVerifier(password string, salt []byte, iterations int) (string, error) {
	salted, err := pbkdf2.Key(sha256.New, password, salt, iterations, sha256.Size)
	if err != nil {
		return "", err
	}
	clientKey := hmacSHA256(salted, "Client Key")
	storedKey := sha256.Sum256(clientKey)
	serverKey := hmacSHA256(salted, "Server Key")
	b64 := base64.StdEncoding.EncodeToString
	return fmt.Sprintf("SCRAM-SHA-256$%d:%s$%s:%s", iterations, b64(salt), b64(storedKey[:]), b64(serverKey)), nil
}

func hmacSHA256(key []byte, msg string) []byte {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(msg))
	return h.Sum(nil)
}
