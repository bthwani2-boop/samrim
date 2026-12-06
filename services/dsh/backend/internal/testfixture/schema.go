// Package testfixture initializes only dedicated, disposable owner test schemas.
// Reviewed database bootstrap remains owned by ownerbootstrap.
package testfixture

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

var schemaName = regexp.MustCompile("^[a-z][a-z0-9_]{0,62}$")
var domainFile = regexp.MustCompile("^[0-9]{2}_[a-z][a-z0-9_]*[.]sql$")

const maxFixtureSQL = 512 * 1024

type fixtureSource struct {
	name string
	sql  string
}

// Prepare the entire bounded source before touching PostgreSQL. The fixture
// consumes current owner baseline files, not a second baseline or migration
// history. The callers continue to own the exact source checkout and test DB.
func prepareFixture(owner, schema, directory string) ([]fixtureSource, error) {
	if (owner != "dsh" && owner != "identity") || !schemaName.MatchString(schema) ||
		!strings.HasPrefix(schema, owner+"_test_") || len(schema) == len(owner+"_test_") {
		return nil, errors.New("unsafe owner fixture schema")
	}
	dir, err := filepath.Abs(directory)
	if err != nil || !strings.HasSuffix(filepath.ToSlash(dir), "/services/"+owner+"/database/schema") {
		return nil, errors.New("canonical owner schema directory required")
	}
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, errors.New("fixture baseline directory unavailable")
	}
	samePath := resolved == dir
	if runtime.GOOS == "windows" {
		samePath = strings.EqualFold(resolved, dir)
	}
	if !samePath {
		return nil, errors.New("fixture baseline directory must not be redirected")
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("fixture baseline directory not regular")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, errors.New("fixture baseline root unavailable")
	}
	defer root.Close()
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		return nil, errors.New("fixture baseline root changed")
	}
	directoryHandle, err := root.Open(".")
	if err != nil {
		return nil, errors.New("owner baseline unavailable")
	}
	entries, readErr := directoryHandle.ReadDir(-1)
	closeErr := directoryHandle.Close()
	if readErr != nil || closeErr != nil || len(entries) == 0 {
		return nil, errors.New("owner baseline unavailable")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	files := make([]fixtureSource, 0, len(entries))
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !domainFile.MatchString(entry.Name()) {
			return nil, fmt.Errorf("unexpected baseline entry %s", entry.Name())
		}
		before, err := root.Lstat(entry.Name())
		if err != nil || !before.Mode().IsRegular() || before.Size() < 1 || before.Size() > maxFixtureSQL {
			return nil, fmt.Errorf("unsafe baseline file %s", entry.Name())
		}
		file, err := root.Open(entry.Name())
		if err != nil {
			return nil, fmt.Errorf("cannot open baseline file %s", entry.Name())
		}
		current, statErr := file.Stat()
		if statErr != nil || !current.Mode().IsRegular() || !os.SameFile(before, current) {
			file.Close()
			return nil, fmt.Errorf("baseline file changed %s", entry.Name())
		}
		data, readErr := io.ReadAll(io.LimitReader(file, maxFixtureSQL+1))
		closeErr := file.Close()
		if readErr != nil || closeErr != nil || len(data) > maxFixtureSQL ||
			int64(len(data)) != current.Size() || !utf8.Valid(data) || strings.ContainsRune(string(data), 0) ||
			!strings.Contains(string(data), "__SCHEMA__") {
			return nil, fmt.Errorf("invalid baseline %s", entry.Name())
		}
		text := string(data)
		if strings.Contains(text, "CREATE SCHEMA IF NOT EXISTS") {
			return nil, errors.New("fixture baseline must not overlay a namespace")
		}
		count := strings.Count(text, "CREATE SCHEMA __SCHEMA__;")
		// The first domain file creates the namespace, all later files consume it.
		if (len(files) == 0 && (count != 1 || !strings.HasPrefix(entry.Name(), "00_"))) || (len(files) > 0 && count != 0) {
			return nil, errors.New("fixture baseline must create exactly one fresh namespace")
		}
		files = append(files, fixtureSource{name: entry.Name(), sql: strings.ReplaceAll(text, "__SCHEMA__", schema)})
	}

	return files, nil
}

func Fresh(t testing.TB, ctx context.Context, db *sql.DB, owner, schema, directory string) {
	t.Helper()
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" {
		t.Fatal("isolated fixture opt-in required")
	}
	files, err := prepareFixture(owner, schema, directory)
	if err != nil {
		t.Fatal(err)
	}
	requireIsolatedFixture(t)
	if db == nil {
		t.Fatal("isolated fixture database required")
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	// Prove the actual loopback session and restricted owner in the same
	// transaction that creates the fresh namespace.
	login, err := readFixtureLogin(ctx, tx)
	if err != nil || !login.valid() || !fixturePrincipalAllowed(owner, login.database, login.user) {
		t.Fatal("fixture database and role not admitted")
	}
	var exists bool
	if err = tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1)", schema).Scan(&exists); err != nil || exists {
		t.Fatal("fresh fixture requires an absent schema")
	}
	for _, file := range files {
		if _, err = tx.ExecContext(ctx, file.sql); err != nil {
			t.Fatalf("owner baseline %s: %v", file.name, err)
		}
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
}

// fixtureLogin is the shared native proof of the actual database owner,
// not an environment-variable claim. Fresh and regression stages retain
// their distinct allowed database/role pairs.
type fixtureLogin struct {
	database, user, sessionUser string
	localOwner                  bool
}

func (p fixtureLogin) valid() bool {
	return p.localOwner && p.database != "" && p.user != "" && p.user == p.sessionUser
}

func (p fixtureLogin) matches(database, role string) bool {
	return p.valid() && p.database == database && p.user == role
}

type fixtureLoginQuery interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readFixtureLogin(ctx context.Context, query fixtureLoginQuery) (fixtureLogin, error) {
	var p fixtureLogin
	err := query.QueryRowContext(ctx, `SELECT current_database(), current_user, session_user,
   pg_catalog.inet_server_addr()='127.0.0.1'::inet
   AND d.datdba = r.oid AND r.rolcanlogin
   AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
   AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid OR m.roleid = r.oid)
   FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON d.datname = current_database()
   WHERE r.rolname = current_user`).Scan(&p.database, &p.user, &p.sessionUser, &p.localOwner)
	return p, err
}

const (
	joinedIdentityDatabase = "bthwani_identity_joined_test"
	joinedIdentityRole     = "bthwani_identity_joined_owner"
)

// Fixture-only identities remain distinct for each owner and test purpose.
const (
	OrderabilityDatabase = ownerschema.OrderabilityDatabase
	OrderabilityRole     = ownerschema.OrderabilityOwnerRole
	MerchantDatabase     = "bthwani_dsh_merchant_test"
	MerchantRole         = "bthwani_dsh_merchant_owner"
	CaptainDatabase      = "bthwani_dsh_captain_test"
	CaptainRole          = "bthwani_dsh_captain_owner"
	CaptainContainer     = "bthwani-ci-dsh-captain-pg"
)

func fixturePrincipalAllowed(owner, database, role string) bool {
	switch owner {
	case "identity":
		return database == joinedIdentityDatabase && role == joinedIdentityRole
	case "dsh":
		return (database == OrderabilityDatabase && role == OrderabilityRole) ||
			(database == MerchantDatabase && role == MerchantRole) ||
			(database == CaptainDatabase && role == CaptainRole)
	default:
		return false
	}
}

// AdmitOwnerDSN admits only a canonical disposable principal and an exact
// loopback URI with a 256-bit ephemeral hex credential. No driver overrides.
func AdmitOwnerDSN(owner, database, role, raw, hostAddr, service string) bool {
	if hostAddr != "" || service != "" || !fixturePrincipalAllowed(owner, database, role) {
		return false
	}
	password, ok := strings.CutPrefix(raw, "postgres://"+role+":")
	if !ok {
		return false
	}
	password, ok = strings.CutSuffix(password, "@127.0.0.1:5432/"+database+"?sslmode=disable")
	return ok && len(password) == 64 && strings.IndexFunc(password, func(r rune) bool {
		return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f')
	}) == -1
}

func admittedJoinedIdentityDSN(raw string) bool {
	return AdmitOwnerDSN("identity", joinedIdentityDatabase, joinedIdentityRole, raw, "", "")
}

func requireIsolatedFixture(t testing.TB) {
	t.Helper()
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		os.Getenv("PGHOSTADDR") != "" || os.Getenv("PGSERVICE") != "" {
		t.Fatal("isolated fixture opt-in and unredirected endpoint required")
	}
	if _, err := os.Stat("/.dockerenv"); err != nil {
		t.Fatal("fixture requires disposable Docker")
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
}

// OpenJoinedIdentity provides the distinct Identity connection for a joined
// test. Fresh independently proves its database ownership before any SQL write.
func OpenJoinedIdentity(t testing.TB) (*sql.DB, string) {
	t.Helper()
	dsn := os.Getenv("BTHWANI_JOINED_IDENTITY_DATABASE_URL")
	requireIsolatedFixture(t)
	if !admittedJoinedIdentityDSN(dsn) {
		t.Fatal("joined Identity requires its exact disposable owner connection")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("joined Identity connection unavailable")
	}
	t.Cleanup(func() {
		if err := db.Close(); err != nil {
			t.Error("joined Identity fixture close failed")
		}
	})
	return db, dsn
}
