package storeavailability

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type storeFixtureStage struct {
	dsnEnv, containerEnv, container, database, role string
}

func orderabilityFixture(t *testing.T, prefix string, timeout time.Duration) (*sql.DB, context.Context, string, string) {
	t.Helper()
	return storePostgresFixture(t, storeFixtureStage{
		"BTHWANI_DSH_TEST_DATABASE_URL", "BTHWANI_DSH_TEST_CONTAINER",
		"bthwani-session02-orderability-pg", "orderability_agent02", "bthwani_agent02",
	}, prefix, timeout)
}

func merchantFixture(t *testing.T, prefix string, timeout time.Duration) (*sql.DB, context.Context, string, string) {
	t.Helper()
	return storePostgresFixture(t, storeFixtureStage{
		"BTHWANI_MERCHANT_TEST_DATABASE_URL", "BTHWANI_MERCHANT_TEST_CONTAINER",
		"bthwani-session01-merchant-pg", "merchant_agent01", "bthwani_session01",
	}, prefix, timeout)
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
	u, err := url.Parse(dsn)
	if err != nil || u == nil || u.User == nil || u.Scheme != "postgres" ||
		u.Host != "127.0.0.1:5432" || u.Path != "/"+stage.database ||
		u.User.Username() != stage.role || u.RawQuery != "sslmode=disable" ||
		u.Fragment != "" || u.RawPath != "" || u.Opaque != "" ||
		os.Getenv("PGHOSTADDR") != "" || os.Getenv("PGSERVICE") != "" ||
		os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		os.Getenv(stage.containerEnv) != stage.container {
		t.Fatal("refusing non-disposable Store fixture database")
	}
	if _, err := os.Stat("/.dockerenv"); err != nil {
		t.Fatal("fixture requires Docker")
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		t.Fatal("fixture network unavailable")
	}
	loopback := false
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}
		if iface.Flags&net.FlagLoopback == 0 {
			t.Fatal("fixture has an active external network")
		}
		loopback = true
	}
	if !loopback {
		t.Fatal("fixture requires loopback")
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
	testfixture.Fresh(t, ctx, db, "dsh", schema, filepath.Join("..", "..", "..", "database", "schema"))
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := db.ExecContext(cleanup, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error("fixture cleanup failed")
		}
	})
	return db, ctx, schema, dsn
}
