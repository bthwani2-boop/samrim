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
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type storeFixtureStage struct {
	dsnEnv, containerEnv, container, database, role string
}

var orderabilityStage = storeFixtureStage{
	"BTHWANI_DSH_TEST_DATABASE_URL", "BTHWANI_DSH_TEST_CONTAINER",
	"bthwani-session02-orderability-pg", "orderability_agent02", "bthwani_agent02",
}
var merchantStage = storeFixtureStage{
	"BTHWANI_MERCHANT_TEST_DATABASE_URL", "BTHWANI_MERCHANT_TEST_CONTAINER",
	"bthwani-session01-merchant-pg", "merchant_agent01", "bthwani_session01",
}

func orderabilityFixture(t *testing.T, prefix string, timeout time.Duration) (*sql.DB, context.Context, string, string) {
	t.Helper()
	return storePostgresFixture(t, orderabilityStage, prefix, timeout)
}

func merchantFixture(t *testing.T, prefix string, timeout time.Duration) (*sql.DB, context.Context, string, string) {
	t.Helper()
	return storePostgresFixture(t, merchantStage, prefix, timeout)
}

// Both stages admit only the explicit local container endpoint. The exact
// query prevents lib/pq overrides; a missing password must not consult ambient
// credentials. The actual role and fresh baseline are verified separately.
func admitStoreFixtureDSN(stage storeFixtureStage, dsn, container, isolated, hostAddr, service string) bool {
	u, err := url.Parse(dsn)
	if err != nil || u == nil || u.User == nil || u.Scheme != "postgres" ||
		u.Host != "127.0.0.1:5432" || u.Path != "/"+stage.database ||
		u.User.Username() != stage.role || u.RawQuery != "sslmode=disable" ||
		u.Fragment != "" || u.RawFragment != "" || u.RawPath != "" || u.Opaque != "" ||
		u.ForceQuery || strings.Contains(dsn, "#") || hostAddr != "" || service != "" ||
		isolated != "true" || container != stage.container {
		return false
	}
	password, present := u.User.Password()
	return present && password != ""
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

func TestStorePostgresFixtureDSNAdmission(t *testing.T) {
	for _, stage := range []storeFixtureStage{orderabilityStage, merchantStage} {
		t.Run(stage.database, func(t *testing.T) {
			base := "postgres://" + stage.role + ":fixture-only@127.0.0.1:5432/" + stage.database + "?sslmode=disable"
			if !admitStoreFixtureDSN(stage, base, stage.container, "true", "", "") {
				t.Fatal("exact disposable stage denied")
			}
			for _, input := range []struct{ name, dsn, container, mode, hostAddr, service string }{
				{"missing password", strings.Replace(base, ":fixture-only", "", 1), stage.container, "true", "", ""},
				{"empty password", strings.Replace(base, "fixture-only", "", 1), stage.container, "true", "", ""},
				{"wrong role", strings.Replace(base, stage.role, "other", 1), stage.container, "true", "", ""},
				{"wrong database", strings.Replace(base, stage.database, "other", 1), stage.container, "true", "", ""},
				{"remote host", strings.Replace(base, "127.0.0.1", "198.51.100.25", 1), stage.container, "true", "", ""},
				{"retired forward", strings.Replace(base, ":5432", ":35328", 1), stage.container, "true", "", ""},
				{"wrong container", base, "other", "true", "", ""},
				{"missing container", base, "", "true", "", ""},
				{"missing opt-in", base, stage.container, "", "", ""},
				{"ambient hostaddr", base, stage.container, "true", "127.0.0.1", ""},
				{"ambient service", base, stage.container, "true", "", "other"},
				{"hostaddr override", base + "&hostaddr=198.51.100.25", stage.container, "true", "", ""},
				{"host override", base + "&host=198.51.100.25", stage.container, "true", "", ""},
				{"database override", base + "&dbname=other", stage.container, "true", "", ""},
				{"duplicate SSL", base + "&sslmode=disable", stage.container, "true", "", ""},
				{"conflicting SSL", base + "&sslmode=require", stage.container, "true", "", ""},
				{"query override", base + "&connect_timeout=5", stage.container, "true", "", ""},
				{"malformed encoding", base + "&bad%ZZ=value", stage.container, "true", "", ""},
				{"fragment", base + "#host=other", stage.container, "true", "", ""},
				{"empty fragment", base + "#", stage.container, "true", "", ""},
				{"opaque", "postgres:" + stage.database + "?sslmode=disable", stage.container, "true", "", ""},
			} {
				t.Run(input.name, func(t *testing.T) {
					if admitStoreFixtureDSN(stage, input.dsn, input.container, input.mode, input.hostAddr, input.service) {
						t.Fatal("unsafe fixture admitted")
					}
				})
			}
		})
	}
}
