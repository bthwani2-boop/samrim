package ownerschema

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"os"
	"testing"
	"time"

	"github.com/lib/pq"
)

func TestIsolatedCheckoutPrincipal(t *testing.T) {
	for _, tc := range []struct {
		db, role string
		allowed  bool
	}{
		{DevelopmentDatabase, DevelopmentRuntimeRole, true},
		{DevelopmentDatabase, "bthwani_refoundation_admin", false},
		{DevelopmentDatabase, "bthwani_ci", false},
		{"bthwani_refoundation", DevelopmentRuntimeRole, false},
		{"bthwani_refoundation", "bthwani_ci", false},
		{"bthwani_dsh_regression_test", "bthwani_dsh_regression_owner", true},
		{"bthwani_dsh_regression_test", "bthwani_ci", false},
		{"bthwani_refoundation", "bthwani_dsh_regression_owner", false},
		{"bthwani_dsh_regression_test", "bthwani_wlt_dsh_fixture", false},
		{"bthwani_dsh_regression_test", DevelopmentRuntimeRole, false},
		{DevelopmentDatabase, "bthwani_dsh_regression_owner", false},
		{"bthwani_refoundation", "bthwani_agent02", false},
		{"orderability_agent02", "bthwani_agent02", false},
		{"bthwani_dsh_orderability_test", "bthwani_dsh_orderability_owner", true},
		{"bthwani_dsh_orderability_test", "bthwani_agent02", false},
		{"orderability_agent02", "bthwani_ci", false},
		{"orderability_agent02", DevelopmentRuntimeRole, false},
		{"orderability_agent02", "bthwani_refoundation_admin", false},
		{DevelopmentDatabase, "bthwani_agent02", false},
		{"merchant_agent01", "bthwani_session01", false},
		{"refoundation_captain_agent02", "bt_cap_s02", false},
		{"bthwani_refoundation", "bthwani_refoundation_admin", false},
		{"bthwani_dsh_dev_backup", DevelopmentRuntimeRole, false},
		{"bthwani_identity_dev", DevelopmentRuntimeRole, false},
		{"bthwani_wlt_dev", DevelopmentRuntimeRole, false},
		{"", "", false},
	} {
		if IsolatedCheckoutPrincipal(tc.db, tc.role, true) != tc.allowed || IsolatedCheckoutPrincipal(tc.db, tc.role, false) {
			t.Errorf("incorrect admission for %q / %q", tc.db, tc.role)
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
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "INSERT INTO dsh_test_agent01.service_cities(id,active,timezone_name) VALUES ('runtime-proof',true,'Asia/Aden')"); err != nil {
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
	// The actual owner login is valid; the same effective role obtained
	// by a different PostgreSQL session is not. SET LOCAL confines the
	// negative test to its disposable transaction.
	t.Run("exact checkout login principal", func(t *testing.T) {
		native, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			t.Fatal(err)
		}
		defer native.Rollback()
		if err := VerifyCheckoutTransaction(ctx, native); err != nil {
			t.Fatalf("real runtime login rejected: %v", err)
		}
		if err := native.Rollback(); err != nil {
			t.Fatal(err)
		}
		switched, err := admin.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer switched.Rollback()
		if _, err := switched.ExecContext(ctx, "SET LOCAL ROLE bthwani_dsh_runtime"); err != nil {
			t.Fatal(err)
		}
		var database, role string
		var same bool
		if err := switched.QueryRowContext(ctx, "SELECT pg_catalog.current_database(),current_user,session_user=current_user").Scan(&database, &role, &same); err != nil || database != DevelopmentDatabase || role != DevelopmentRuntimeRole || same {
			t.Fatalf("fixture did not establish mismatched login: %v", err)
		}
		if err := VerifyCheckoutTransaction(ctx, switched); err == nil {
			t.Fatal("assumed role admitted")
		}
		if err := switched.Rollback(); err != nil {
			t.Fatal(err)
		}
		if err := VerifyCheckoutTransaction(ctx, nil); err == nil {
			t.Fatal("nil transaction admitted")
		}
	})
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
