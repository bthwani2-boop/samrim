package session

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "github.com/lib/pq"
)

type identityFixtureTarget uint8

const (
	identityReadbackFixture identityFixtureTarget = iota + 1
	identityRefreshFixture
	identityCaptainFixture
	identityOperatorAdminFixture
	identityWebAuthnFixture
	identityInitialRootFixture
)

const (
	identityReadbackDatabase = "bthwani_identity_test"
	identityRestoreDatabase  = "bthwani_identity_restore_test"
	identityReadbackRole     = "bthwani_identity_test_owner"
)

type identityFixtureProfile struct {
	database, role, urlEnv, schemaPrefix string
	containerEnv, containerName          string
}

func identityProfile(target identityFixtureTarget) (identityFixtureProfile, bool) {
	switch target {
	case identityReadbackFixture:
		return identityFixtureProfile{identityReadbackDatabase, identityReadbackRole, "IDENTITY_TEST_DATABASE_URL", "identity_test_agent03_", "", ""}, true
	case identityRefreshFixture:
		return identityFixtureProfile{identityReadbackDatabase, identityReadbackRole, "IDENTITY_TEST_DATABASE_URL", "identity_test_refresh_", "", ""}, true
	case identityCaptainFixture:
		return identityFixtureProfile{"bthwani_identity_joined_test", "bthwani_identity_joined_owner", "BTHWANI_JOINED_IDENTITY_DATABASE_URL", "identity_test_captain_s02_", "BTHWANI_CAPTAIN_TEST_CONTAINER", "bthwani-ci-dsh-captain-pg"}, true
	case identityOperatorAdminFixture:
		return identityFixtureProfile{"bthwani_identity_operator_test", "bthwani_identity_operator_owner", "BTHWANI_OPERATOR_TEST_DATABASE_URL", "identity_test_operator_admin_", "BTHWANI_OPERATOR_TEST_CONTAINER", "bthwani-ci-identity-operator-pg"}, true
	case identityWebAuthnFixture:
		return identityFixtureProfile{"bthwani_identity_webauthn_test", "bthwani_identity_webauthn_owner", "BTHWANI_OPERATOR_PASSKEY_DATABASE_URL", "identity_test_webauthn_s02_", "BTHWANI_OPERATOR_PASSKEY_CONTAINER", "bthwani-ci-identity-webauthn-pg"}, true
	case identityInitialRootFixture:
		return identityFixtureProfile{"bthwani_identity_webauthn_test", "bthwani_identity_webauthn_owner", "BTHWANI_OPERATOR_PASSKEY_DATABASE_URL", "identity_test_root_s02_", "BTHWANI_OPERATOR_PASSKEY_CONTAINER", "bthwani-ci-identity-webauthn-pg"}, true
	default:
		return identityFixtureProfile{}, false
	}
}

// Admit only the exact fixture connection for the selected native CI stage.
// No query override, alternate host, database alias, or fallback credentials.
func disposableIdentityURL(raw string, target identityFixtureTarget) bool {
	p, ok := identityProfile(target)
	if !ok {
		return false
	}
	password, ok := strings.CutPrefix(raw, "postgres://"+p.role+":")
	if !ok {
		return false
	}
	password, ok = strings.CutSuffix(password, "@127.0.0.1:5432/"+p.database+"?sslmode=disable")
	return ok && len(password) == 64 && strings.IndexFunc(password, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) == -1
}

func TestDedicatedIdentityReadbackFixture(t *testing.T) {
	for _, target := range []identityFixtureTarget{identityReadbackFixture, identityRefreshFixture} {
		p, ok := identityProfile(target)
		if !ok || p.database != "bthwani_identity_test" || p.role != "bthwani_identity_test_owner" {
			t.Fatal("Identity readback must use its dedicated database and fixture owner")
		}
	}
}

func TestRetiredIdentityFixturePrincipalsDenied(t *testing.T) {
	password := strings.Repeat("a", 64)
	for _, tc := range []struct {
		target         identityFixtureTarget
		database, role string
	}{
		{identityOperatorAdminFixture, "refoundation_operator_agent02", "bt_op_s02"},
		{identityWebAuthnFixture, "refoundation_webauthn_s02", "bthwani_fido_s02"},
		{identityInitialRootFixture, "refoundation_webauthn_s02", "bthwani_fido_s02"},
	} {
		raw := "postgres://" + tc.role + ":" + password + "@127.0.0.1:5432/" + tc.database + "?sslmode=disable"
		if disposableIdentityURL(raw, tc.target) {
			t.Fatal("retired Identity principal admitted")
		}
	}
}

func TestDisposableIdentityURLAdmission(t *testing.T) {
	pw := strings.Repeat("a", 64)
	for _, target := range []identityFixtureTarget{identityReadbackFixture, identityRefreshFixture, identityCaptainFixture, identityOperatorAdminFixture, identityWebAuthnFixture, identityInitialRootFixture} {
		p, _ := identityProfile(target)
		valid := "postgres://" + p.role + ":" + pw + "@127.0.0.1:5432/" + p.database + "?sslmode=disable"
		if !disposableIdentityURL(valid, target) {
			t.Fatal("canonical disposable connection refused")
		}
		for _, raw := range []string{
			"", "postgres://localhost", strings.Replace(valid, "127.0.0.1", "postgres", 1),
			strings.Replace(valid, p.database, p.database+"_live", 1),
			strings.Replace(valid, p.role, "postgres", 1),
			strings.Replace(valid, pw, "short", 1), valid + "&host=external",
			valid + "&sslmode=require", valid + "#fragment", valid + "&sslmode=disable",
			strings.Replace(valid, pw, strings.ToUpper(pw), 1),
		} {
			if disposableIdentityURL(raw, target) {
				t.Fatal("non-disposable connection admitted")
			}
		}
		if (target != identityReadbackFixture && target != identityRefreshFixture) && disposableIdentityURL(valid, identityReadbackFixture) {
			t.Fatal("cross-stage connection admitted")
		}
		if disposableIdentityURL(valid, 0) {
			t.Fatal("unknown fixture admitted")
		}
	}
}

// Own the complete fixture lifecycle: isolation, exact principal admission,
// new random namespace, atomic application of the complete baseline, and cleanup.
func freshIdentityFixture(t *testing.T, target identityFixtureTarget) (*sql.DB, context.Context, string, string) {
	t.Helper()
	p, ok := identityProfile(target)
	if !ok {
		t.Fatal("unknown Identity fixture")
	}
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
	raw := os.Getenv(p.urlEnv)
	if os.Getenv("PGHOSTADDR") != "" || os.Getenv("PGSERVICE") != "" || !disposableIdentityURL(raw, target) || (p.containerEnv != "" && os.Getenv(p.containerEnv) != p.containerName) {
		t.Fatal("disposable Identity stage not admitted")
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
	var random [8]byte
	if _, err = rand.Read(random[:]); err != nil {
		t.Fatal(err)
	}
	schema := p.schemaPrefix + hex.EncodeToString(random[:])
	if !schemaRule.MatchString(schema) {
		t.Fatal("invalid synthetic schema name")
	}
	dir := filepath.Join("..", "..", "..", "database", "schema")
	names := []string{"00_identity.sql", "10_verification.sql", "20_sessions.sql", "30_operator_permissions.sql", "40_operator_passkeys.sql"}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != len(names) {
		t.Fatal("incomplete Identity baseline")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal("cannot start fixture transaction")
	}
	defer tx.Rollback()
	var admitted bool
	err = tx.QueryRowContext(ctx, "SELECT current_database()=$1 AND current_user=$2 AND session_user=current_user AND pg_catalog.inet_server_addr()='127.0.0.1'::inet AND r.rolcanlogin AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid) AND EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE d.datname=current_database() AND d.datdba=r.oid) AND NOT r.rolsuper AND NOT r.rolcreaterole AND NOT r.rolcreatedb AND NOT r.rolreplication AND NOT r.rolbypassrls AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$3) FROM pg_catalog.pg_roles r WHERE r.rolname=current_user", p.database, p.role, schema).Scan(&admitted)
	if err != nil || !admitted {
		t.Fatal("fixture requires exact unprivileged principal and new schema")
	}
	for i, entry := range entries {
		if !entry.Type().IsRegular() || entry.Name() != names[i] {
			t.Fatal("unexpected Identity baseline source")
		}
		sqlBytes, e := os.ReadFile(filepath.Join(dir, entry.Name()))
		if e != nil || !strings.Contains(string(sqlBytes), "__SCHEMA__") {
			t.Fatalf("invalid Identity baseline %s", entry.Name())
		}
		if _, e = tx.ExecContext(ctx, strings.ReplaceAll(string(sqlBytes), "__SCHEMA__", schema)); e != nil {
			t.Fatalf("Identity baseline %s: %v", entry.Name(), e)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cleanupCtx, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		if _, e := db.ExecContext(cleanupCtx, "DROP SCHEMA "+schema+" CASCADE"); e != nil {
			t.Error("disposable Identity schema cleanup failed")
			return
		}
		var exists bool
		if e := db.QueryRowContext(cleanupCtx, "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1)", schema).Scan(&exists); e != nil || exists {
			t.Error("disposable Identity schema absence unproven")
		}
	})
	return db, ctx, schema, raw
}
