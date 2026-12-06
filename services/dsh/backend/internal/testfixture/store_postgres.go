package testfixture

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type storeFixtureStage struct {
	dsnEnv, containerEnv, container, database, role string
}

var orderabilityStage = storeFixtureStage{
	"BTHWANI_DSH_TEST_DATABASE_URL", "BTHWANI_DSH_TEST_CONTAINER",
	"bthwani-ci-dsh-orderability-pg", OrderabilityDatabase, OrderabilityRole,
}
var merchantStage = storeFixtureStage{
	"BTHWANI_MERCHANT_TEST_DATABASE_URL", "BTHWANI_MERCHANT_TEST_CONTAINER",
	"bthwani-ci-dsh-merchant-pg", MerchantDatabase, MerchantRole,
}

func OrderabilityFixture(t *testing.T, prefix string, timeout time.Duration) (*sql.DB, context.Context, string, string) {
	t.Helper()
	return storePostgresFixture(t, orderabilityStage, prefix, timeout)
}

func MerchantFixture(t *testing.T, prefix string, timeout time.Duration) (*sql.DB, context.Context, string, string) {
	t.Helper()
	return storePostgresFixture(t, merchantStage, prefix, timeout)
}

// Both stages admit only the explicit local container endpoint. The exact
// query prevents lib/pq overrides; a missing password must not consult ambient
// credentials. The actual role and fresh baseline are verified separately.
func admitStoreFixtureDSN(stage storeFixtureStage, dsn, container, isolated, hostAddr, service string) bool {
	return isolated == "true" && container == stage.container &&
		AdmitOwnerDSN("dsh", stage.database, stage.role, dsn, hostAddr, service)
}

// One admission and lifecycle for the two exact native CI stages. The
// testfixture owner independently verifies the actual database and role,
// reads the canonical baseline, and refuses any existing namespace.
func storePostgresFixture(t *testing.T, stage storeFixtureStage, prefix string, timeout time.Duration) (*sql.DB, context.Context, string, string) {
	t.Helper()
	dsn := os.Getenv(stage.dsnEnv)
	if dsn == "" {
		if os.Getenv(stage.containerEnv) != "" {
			t.Fatal("incomplete disposable PostgreSQL fixture")
		}
		t.Skip("NOT_RUN: dedicated disposable PostgreSQL not configured")
	}
	if !admitStoreFixtureDSN(stage, dsn, os.Getenv(stage.containerEnv), os.Getenv("BTHWANI_ISOLATED_TEST_MODE"), os.Getenv("PGHOSTADDR"), os.Getenv("PGSERVICE")) {
		t.Fatal("refusing non-disposable Store fixture database")
	}
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	t.Cleanup(cancel)
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("fixture connection configuration failed")
	}
	t.Cleanup(func() {
		if err := db.Close(); err != nil {
			t.Error("fixture close failed")
		}
	})
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		t.Fatal("fixture entropy unavailable")
	}
	schema := fmt.Sprintf("dsh_test_%s_%x", prefix, suffix)
	Fresh(t, ctx, db, "dsh", schema, filepath.Join("..", "..", "..", "database", "schema"))
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := db.ExecContext(cleanup, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error("fixture cleanup failed")
		}
	})
	return db, ctx, schema, dsn
}
