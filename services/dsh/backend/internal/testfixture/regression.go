package testfixture

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

func OpenRegressionOwner(t *testing.T) (*sql.DB, string) {
	t.Helper()
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" {
		t.Skip("requires explicitly isolated owner PostgreSQL")
	}
	if os.Getenv("REF_POSTGRES_DB") != "bthwani_dsh_regression_test" ||
		os.Getenv("REF_POSTGRES_USER") != "bthwani_dsh_regression_owner" ||
		os.Getenv("DSH_DB_HOST") != "127.0.0.1" ||
		os.Getenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION") == "true" {
		t.Fatal("refusing noncanonical disposable health fixture")
	}
	db, err := ownerschema.OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	var isolated bool
	if err := db.QueryRowContext(ctx, `SELECT current_database()='bthwani_dsh_regression_test'
		AND current_user='bthwani_dsh_regression_owner' AND session_user=current_user
		AND pg_catalog.inet_server_addr()='127.0.0.1'::inet AND d.datdba=r.oid AND r.rolcanlogin
		AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
		FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON d.datname=current_database()
		WHERE r.rolname=current_user`).Scan(&isolated); err != nil || !isolated {
		t.Fatalf("disposable fixture principal not proven: %v", err)
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		t.Fatal(err)
	}
	return db, "dsh_test_discovery_" + hex.EncodeToString(nonce[:])
}

func DSHBaselineDirectory() string {
	return filepath.Join("..", "..", "..", "database", "schema")
}

// These tests only run under the native CI fixture runner, which explicitly
// creates the two disposable databases in a network-disabled container.
func RequireRegressionBoundaryFixture(t *testing.T) {
	t.Helper()
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || os.Getenv("DSH_TEST_SEED_BOUNDARY") != "true" {
		t.Skip("requires explicitly disposable DSH boundary fixture")
	}
	_, _ = OpenRegressionOwner(t)
}

func ProveBoundaryFixturePrincipal(t *testing.T, db *sql.DB, name, role string) {
	t.Helper()
	var admitted bool
	err := db.QueryRowContext(t.Context(), `SELECT current_database()=$1 AND current_user=$2 AND session_user=$2
 AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)
 AND EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE d.datname=$1 AND d.datdba=r.oid)
 AND pg_catalog.to_regclass('dsh_test_seed_boundary.public_revision') IS NOT NULL
 FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`, name, role).Scan(&admitted)
	if err != nil || !admitted {
		t.Fatalf("disposable alternate fixture principal not proven: %v", err)
	}
}
