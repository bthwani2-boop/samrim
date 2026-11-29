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

// The existing testfixture owner verifies the real database identity, grants
// and fresh baseline before any mutation. This boundary only admits the CI
// container endpoint, never a forwarded host database or retained schema.
func orderabilityFixture(t *testing.T, prefix string, timeout time.Duration) (*sql.DB, context.Context, string, string) {
	t.Helper()
	dsn := os.Getenv("BTHWANI_DSH_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("NOT_RUN: dedicated disposable orderability PostgreSQL not configured")
	}
	u, err := url.Parse(dsn)
	if err != nil || u == nil || u.User == nil || u.Scheme != "postgres" ||
		u.Host != "127.0.0.1:5432" || u.Path != "/orderability_agent02" ||
		u.User.Username() != "bthwani_agent02" || u.RawQuery != "sslmode=disable" ||
		u.Fragment != "" || u.RawPath != "" || u.Opaque != "" ||
		os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		os.Getenv("BTHWANI_DSH_TEST_CONTAINER") != "bthwani-session02-orderability-pg" {
		t.Fatal("refusing non-disposable orderability database")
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
