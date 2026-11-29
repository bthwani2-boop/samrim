package dbscope

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"
)

func TestOwnerScopeAdmission(t *testing.T) {
	for _, schema := range []string{"dsh", "dsh_test_dev", "dsh_test_" + strings.Repeat("x", 54)} {
		if err := validateScope(schema, []string{"stores"}); err != nil {
			t.Errorf("valid owner schema %q rejected: %v", schema, err)
		}
	}
	for _, schema := range []string{"", "public", "pg_catalog", "pg_temp", "pg_temp_1", "identity", "wlt", "dsh_test_", "dsh_other", "DSH", "dsh_test_" + strings.Repeat("x", 55), "dsh; DROP TABLE stores"} {
		if err := validateScope(schema, []string{"stores"}); err == nil {
			t.Errorf("non-owner schema %q admitted", schema)
		}
	}
	for _, relations := range [][]string{nil, {""}, {"stores", "other.stores"}, {"Stores"}, {"stores;select 1"}, {strings.Repeat("x", 64)}} {
		if err := validateScope("dsh", relations); err == nil {
			t.Errorf("invalid required relations %q admitted", relations)
		}
	}
	if err := Bind(context.Background(), nil, "dsh", "stores"); err == nil {
		t.Fatal("nil transaction admitted")
	}
	if tx, err := Begin(context.Background(), nil, "dsh", nil, "stores"); err == nil || tx != nil {
		t.Fatal("nil database admitted")
	}
}

func TestDedicatedDevelopmentDatabaseAndCartPrincipal(t *testing.T) {
	for _, tc := range []struct {
		db, role string
		allowed  bool
	}{
		{DevelopmentDatabase, DevelopmentRuntimeRole, true},
		{DevelopmentDatabase, "bthwani_refoundation_admin", false},
		{DevelopmentDatabase, "bthwani_ci", false},
		{"bthwani_refoundation", DevelopmentRuntimeRole, false},
		{"bthwani_refoundation", "bthwani_ci", true},
		{"bthwani_refoundation", "bthwani_agent02", true},
		{"bthwani_refoundation", "bthwani_refoundation_admin", false},
		{"bthwani_dsh_dev_backup", DevelopmentRuntimeRole, false},
		{"bthwani_identity_dev", DevelopmentRuntimeRole, false},
		{"bthwani_wlt_test", DevelopmentRuntimeRole, false},
		{"", "", false},
	} {
		if IsCartPrincipal(tc.db, tc.role) != tc.allowed {
			t.Errorf("incorrect admission for %q / %q", tc.db, tc.role)
		}
	}
	for _, name := range []string{DevelopmentDatabase, "bthwani_refoundation", "bthwani_dsh_dev_backup", "bthwani_identity_dev", ""} {
		if IsDevelopmentDatabase(name) != (name == DevelopmentDatabase || name == "bthwani_refoundation") {
			t.Errorf("incorrect database admission %q", name)
		}
	}
}

func fixtureDatabase(t *testing.T, role, name string) (*sql.DB, context.Context) {
	t.Helper()
	if os.Getenv("BTHWANI_DSH_DEV_DB_PROOF") != "network-none-disposable" {
		t.Skip("requires disposable PostgreSQL owner fixture")
	}
	if _, err := os.Stat("/.dockerenv"); err != nil {
		t.Fatal("refusing integration test outside disposable Docker")
	}
	interfaces, err := net.Interfaces()
	if err != nil || len(interfaces) == 0 {
		t.Fatalf("cannot establish disposable fixture network isolation: %v", err)
	}
	loopbackUp := false
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		if iface.Flags&net.FlagLoopback == 0 {
			t.Fatalf("refusing database fixture with active non-loopback interface %s", iface.Name)
		}
		loopbackUp = true
	}
	if !loopbackUp {
		t.Fatal("disposable fixture loopback is unavailable")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	db, err := sql.Open("postgres", "host=127.0.0.1 port=5432 dbname="+name+" user="+role+" sslmode=disable connect_timeout=2")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		t.Fatal(err)
	}
	return db, ctx
}

func execSQL(t *testing.T, ctx context.Context, db *sql.DB, statement string) {
	t.Helper()
	if _, err := db.ExecContext(ctx, statement); err != nil {
		t.Fatal(err)
	}
}

func requireDenied(t *testing.T, err error) {
	t.Helper()
	var pg *pq.Error
	if !errors.As(err, &pg) || pg.Code != "42501" {
		t.Fatalf("expected SQLSTATE 42501, got %v", err)
	}
}

func TestDedicatedDevelopmentRuntimePostgres(t *testing.T) {
	const schema = "dsh_test_agent01"
	db, ctx := fixtureDatabase(t, DevelopmentRuntimeRole, DevelopmentDatabase)
	if err := VerifyDevelopmentRuntime(ctx, db, schema); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"public", "dsh", "dsh_test_missing", "dsh_test_", "pg_catalog"} {
		if err := VerifyDevelopmentRuntime(ctx, db, name); err == nil {
			t.Fatalf("invalid runtime scope %q admitted", name)
		}
	}
	if err := VerifyDevelopmentRuntime(ctx, nil, schema); err == nil {
		t.Fatal("nil DB admitted")
	}
	var revision int64
	if err := db.QueryRowContext(ctx, "SELECT revision FROM dsh_test_agent01.public_revision WHERE singleton").Scan(&revision); err != nil || revision != 7 {
		t.Fatalf("fixture revision: %d %v", revision, err)
	}
	tx, err := Begin(ctx, db, schema, nil, "service_cities", "public_revision")
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "INSERT INTO service_cities(id,active,timezone_name) VALUES ('runtime-proof',true,'Asia/Aden')"); err != nil {
		t.Fatal(err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM dsh_test_agent01.service_cities WHERE id='runtime-proof'").Scan(&count); err != nil || count != 0 {
		t.Fatalf("rollback failed: %d %v", count, err)
	}
	_, err = db.ExecContext(ctx, "CREATE TABLE dsh_test_agent01.unauthorized_ddl(id int)")
	requireDenied(t, err)
	_, err = db.ExecContext(ctx, "CREATE TEMP TABLE unauthorized_temp(id int)")
	requireDenied(t, err)
	admin, _ := fixtureDatabase(t, "bthwani_agent01_admin", DevelopmentDatabase)
	if err := VerifyDevelopmentRuntime(ctx, admin, schema); err == nil {
		t.Fatal("administrator admitted")
	}
	execSQL(t, ctx, admin, "GRANT TEMP ON DATABASE bthwani_dsh_dev TO bthwani_dsh_runtime")
	t.Cleanup(func() {
		_, _ = admin.ExecContext(ctx, "REVOKE TEMP ON DATABASE bthwani_dsh_dev FROM bthwani_dsh_runtime")
	})
	if err := VerifyDevelopmentRuntime(ctx, db, schema); err == nil {
		t.Fatal("overprivileged runtime admitted")
	}
	execSQL(t, ctx, admin, "REVOKE TEMP ON DATABASE bthwani_dsh_dev FROM bthwani_dsh_runtime")
	if err := VerifyDevelopmentRuntime(ctx, db, schema); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name    string
		setup   string
		cleanup string
	}{
		{"owned table", "CREATE TABLE dsh_test_agent01.runtime_ownership_probe(id int); ALTER TABLE dsh_test_agent01.runtime_ownership_probe OWNER TO bthwani_dsh_runtime", "DROP TABLE dsh_test_agent01.runtime_ownership_probe"},
		{"owned sequence", "CREATE SEQUENCE dsh_test_agent01.runtime_ownership_probe; ALTER SEQUENCE dsh_test_agent01.runtime_ownership_probe OWNER TO bthwani_dsh_runtime", "DROP SEQUENCE dsh_test_agent01.runtime_ownership_probe"},
		{"foreign schema CREATE", "CREATE SCHEMA dsh_test_runtime_admission_probe AUTHORIZATION bthwani_dsh_owner; GRANT CREATE ON SCHEMA dsh_test_runtime_admission_probe TO bthwani_dsh_runtime", "DROP SCHEMA dsh_test_runtime_admission_probe"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			execSQL(t, ctx, admin, tc.setup)
			t.Cleanup(func() { execSQL(t, ctx, admin, tc.cleanup) })
			if err := VerifyDevelopmentRuntime(ctx, db, schema); err == nil {
				t.Fatal("administrative DDL authority admitted")
			}
		})
		if err := VerifyDevelopmentRuntime(ctx, db, schema); err != nil {
			t.Fatalf("restored principal rejected after %s: %v", tc.name, err)
		}
	}
	wrong, _ := fixtureDatabase(t, DevelopmentRuntimeRole, "bthwani_agent01_synthetic")
	if err := VerifyDevelopmentRuntime(ctx, wrong, schema); err == nil {
		t.Fatal("wrong database admitted")
	}
}

func TestOwnerScopedTransactionSearchPathResetsOnPooledConnection(t *testing.T) {
	const schema = "dsh_test_agent01"
	db, ctx := fixtureDatabase(t, "bthwani_agent01_admin", DevelopmentDatabase)
	execSQL(t, ctx, db, "SET search_path TO public")
	execSQL(t, ctx, db, "CREATE TEMP TABLE public_revision(revision bigint)")
	execSQL(t, ctx, db, "INSERT INTO public_revision VALUES (999)")
	execSQL(t, ctx, db, "CREATE TEMP TABLE missing_owner_relation(id int)")
	tx, err := Begin(ctx, db, schema, &sql.TxOptions{ReadOnly: true}, "public_revision")
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var revision int64
	if err := tx.QueryRowContext(ctx, "SELECT revision FROM public_revision").Scan(&revision); err != nil || revision != 7 {
		t.Fatalf("owner shadowed: %d %v", revision, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	assertReset := func() {
		t.Helper()
		var path string
		if err := db.QueryRowContext(ctx, "SHOW search_path").Scan(&path); err != nil || path != "public" {
			t.Fatalf("pooled path leaked: %q %v", path, err)
		}
		if err := db.QueryRowContext(ctx, "SELECT revision FROM public_revision").Scan(&revision); err != nil || revision != 999 {
			t.Fatalf("session fixture unexpectedly altered: %d %v", revision, err)
		}
	}
	assertReset()
	for _, name := range []string{"missing_owner_relation", "absent_everywhere"} {
		if failed, err := Begin(ctx, db, schema, nil, "public_revision", name); err == nil || failed != nil {
			t.Fatalf("missing owner relation %q admitted", name)
		}
		assertReset()
	}
	for _, foreign := range []string{"pg_catalog", "pg_temp", "public", "wlt"} {
		if failed, err := Begin(ctx, db, foreign, nil, "public_revision"); err == nil || failed != nil {
			t.Fatalf("foreign schema %q admitted", foreign)
		}
		assertReset()
	}
	tx, err = Begin(ctx, db, schema, nil, "public_revision")
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	assertReset()
}

func TestTransactionAdmissionFailureAndRecovery(t *testing.T) {
	const schema = "dsh_test_agent01"
	db, ctx := fixtureDatabase(t, DevelopmentRuntimeRole, DevelopmentDatabase)
	admin, _ := fixtureDatabase(t, "bthwani_agent01_admin", DevelopmentDatabase)
	execSQL(t, ctx, admin, "CREATE SCHEMA dsh_test_inaccessible AUTHORIZATION bthwani_dsh_owner")
	execSQL(t, ctx, admin, "CREATE TABLE dsh_test_inaccessible.public_revision(revision bigint)")
	t.Cleanup(func() {
		_, _ = admin.ExecContext(ctx, "DROP SCHEMA dsh_test_inaccessible CASCADE")
	})

	failed, err := Begin(ctx, db, "dsh_test_inaccessible", nil, "public_revision")
	if failed != nil {
		_ = failed.Rollback()
		t.Fatal("inaccessible owner transaction returned")
	}
	requireDenied(t, err)

	tx, err := Begin(ctx, db, schema, nil, "public_revision")
	if err != nil {
		t.Fatal(err)
	}
	if err := Bind(ctx, tx, "public", "public_revision"); err == nil {
		t.Fatal("caller-supplied transaction admitted a foreign schema")
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err := Bind(ctx, tx, schema, "public_revision"); !errors.Is(err, sql.ErrTxDone) {
		t.Fatalf("closed transaction binding: %v", err)
	}

	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if tx, err := Begin(cancelled, db, schema, nil, "public_revision"); !errors.Is(err, context.Canceled) || tx != nil {
		t.Fatalf("cancelled transaction admission: %v", err)
	}
	tx, err = Begin(ctx, db, schema, &sql.TxOptions{ReadOnly: true}, "public_revision")
	if err != nil {
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	if err := VerifyDevelopmentRuntime(ctx, db, schema); err == nil {
		t.Fatal("disconnected runtime admitted")
	}
	if tx, err := Begin(ctx, db, schema, nil, "public_revision"); err == nil || tx != nil {
		t.Fatal("closed database admitted")
	}
}
