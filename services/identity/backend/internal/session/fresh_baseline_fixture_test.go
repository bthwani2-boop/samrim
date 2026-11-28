package session

import (
	"context"
	"database/sql"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "github.com/lib/pq"
)

// A test flag alone or a database name containing "refoundation" cannot
// authorize a destructive fixture. Admit only the existing isolated CI
// database, role, TCP endpoint and exact connection options.
func disposableIdentityURL(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "postgres" || u.Host != "127.0.0.1:5432" ||
		u.Path != "/bthwani_refoundation" || u.RawPath != "" || u.Fragment != "" || u.User == nil ||
		u.User.Username() != "bthwani_ci" || u.RawQuery != "sslmode=disable" {
		return false
	}
	password, ok := u.User.Password()
	return ok && len(password) == 64 && strings.IndexFunc(password, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) == -1
}

func TestDisposableIdentityURLAdmission(t *testing.T) {
	pw := strings.Repeat("a", 64)
	valid := "postgres://bthwani_ci:" + pw + "@127.0.0.1:5432/bthwani_refoundation?sslmode=disable"
	if !disposableIdentityURL(valid) {
		t.Fatal("canonical disposable connection refused")
	}
	for _, raw := range []string{
		"", "postgres://localhost", strings.Replace(valid, "127.0.0.1", "postgres", 1),
		strings.Replace(valid, "bthwani_refoundation", "bthwani_refoundation_live", 1),
		strings.Replace(valid, "bthwani_ci", "postgres", 1),
		strings.Replace(valid, pw, "short", 1), valid + "&host=external",
		valid + "&sslmode=require", valid + "#fragment",
	} {
		if disposableIdentityURL(raw) {
			t.Fatal("non-disposable connection admitted")
		}
	}
}

func openDisposableIdentityFixture(t *testing.T) (*sql.DB, context.Context) {
	t.Helper()
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" {
		t.Skip("NOT_RUN: requires network-disabled disposable PostgreSQL")
	}
	if _, err := os.Stat("/.dockerenv"); err != nil {
		t.Fatal("refusing Identity fixture outside disposable Docker")
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		t.Fatal("cannot establish disposable network isolation")
	}
	loopback := false
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		if iface.Flags&net.FlagLoopback == 0 {
			t.Fatal("refusing active non-loopback fixture network")
		}
		loopback = true
	}
	if !loopback {
		t.Fatal("fixture loopback unavailable")
	}
	raw := os.Getenv("IDENTITY_TEST_DATABASE_URL")
	if !disposableIdentityURL(raw) {
		t.Fatal("disposable Identity connection not admitted")
	}
	db, err := sql.Open("postgres", raw)
	if err != nil {
		t.Fatal("cannot open isolated Identity database")
	}
	t.Cleanup(func() {
		if err := db.Close(); err != nil {
			t.Error("cannot close fixture database")
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Second)
	t.Cleanup(cancel)
	var admitted bool
	err = db.QueryRowContext(ctx, "SELECT current_database()='bthwani_refoundation' AND current_user='bthwani_ci' AND NOT r.rolsuper AND NOT r.rolcreaterole AND NOT r.rolcreatedb AND NOT r.rolreplication AND NOT r.rolbypassrls FROM pg_catalog.pg_roles r WHERE r.rolname=current_user").Scan(&admitted)
	if err != nil || !admitted {
		t.Fatal("disposable Identity database principal not admitted")
	}
	return db, ctx
}

// Apply the actual complete baseline atomically to a new test-owned schema.
// Never overlay an existing namespace or read arbitrary linked SQL.
func initializeFreshIdentityFixture(t testing.TB, ctx context.Context, db *sql.DB, schema string) {
	t.Helper()
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || !schemaRule.MatchString(schema) || !strings.HasPrefix(schema, "identity_test_") {
		t.Fatal("isolated Identity fixture required")
	}
	dir := filepath.Join("..", "..", "..", "database", "schema")
	names := []string{"00_identity.sql", "10_verification.sql", "20_sessions.sql", "30_operator_permissions.sql", "40_operator_passkeys.sql"}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != len(names) {
		t.Fatal("incomplete Identity baseline")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var admitted bool
	if err = tx.QueryRowContext(ctx, "SELECT current_database()='bthwani_refoundation' AND current_user='bthwani_ci' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1)", schema).Scan(&admitted); err != nil || !admitted {
		t.Fatal("Identity fixture requires exact database and new schema")
	}
	for i, entry := range entries {
		if !entry.Type().IsRegular() || entry.Name() != names[i] {
			t.Fatal("unexpected Identity baseline source")
		}
		raw, e := os.ReadFile(filepath.Join(dir, entry.Name()))
		if e != nil || !strings.Contains(string(raw), "__SCHEMA__") {
			t.Fatalf("invalid Identity baseline %s", entry.Name())
		}
		if _, e = tx.ExecContext(ctx, strings.ReplaceAll(string(raw), "__SCHEMA__", schema)); e != nil {
			t.Fatalf("Identity baseline %s: %v", entry.Name(), e)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
}
