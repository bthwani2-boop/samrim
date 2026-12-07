package testfixture

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Run the public fatal-on-error helper in a separate test process. A nil
// database is deliberate: no invalid source may reach a database operation.
func TestFreshRejectsMalformedSourceBeforeDatabase(t *testing.T) {
	if os.Getenv("BTHWANI_FIXTURE_PREFLIGHT_CHILD") == "true" {
		t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
		dir := filepath.Join(t.TempDir(), "services", "dsh", "database", "schema")
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "00_marketplace.sql"), []byte("SELECT '__SCHEMA__';"), 0600); err != nil {
			t.Fatal(err)
		}
		Fresh(t, context.Background(), nil, "dsh", "dsh_test_preflight", dir)
		t.Fatal("malformed fixture admitted")
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestFreshRejectsMalformedSourceBeforeDatabase$")
	cmd.Env = append(os.Environ(), "BTHWANI_FIXTURE_PREFLIGHT_CHILD=true")
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "fixture baseline must create exactly one fresh namespace") || strings.Contains(string(out), "panic:") {
		t.Fatalf("malformed source reached database or wrong rejection: %v\n%s", err, out)
	}
}

func TestPrepareFixtureReadsBothCanonicalOwners(t *testing.T) {
	for _, tc := range []struct {
		owner, path string
	}{
		{"dsh", "../../../database/schema"},
		{"identity", "../../../../identity/database/schema"},
	} {
		t.Run(tc.owner, func(t *testing.T) {
			schema := tc.owner + "_test_fixture"
			entries, err := os.ReadDir(tc.path)
			if err != nil || len(entries) == 0 {
				t.Fatalf("canonical baseline inventory unavailable: %v", err)
			}
			files, err := prepareFixture(tc.owner, schema, tc.path)
			if err != nil {
				t.Fatal(err)
			}
			if len(files) != len(entries) {
				t.Fatalf("incomplete canonical baseline: %d of %d", len(files), len(entries))
			}
			if !strings.Contains(files[0].sql, "CREATE SCHEMA "+schema+";") {
				t.Fatal("missing strict namespace creation")
			}
			for i, file := range files {
				if file.name != entries[i].Name() {
					t.Fatalf("missing or reordered canonical entry: %s, want %s", file.name, entries[i].Name())
				}
				source, err := os.ReadFile(filepath.Join(tc.path, entries[i].Name()))
				if err != nil {
					t.Fatal(err)
				}
				if file.sql != strings.ReplaceAll(string(source), "__SCHEMA__", schema) ||
					strings.Contains(file.sql, "__SCHEMA__") || strings.Contains(file.sql, "CREATE SCHEMA IF NOT EXISTS") {
					t.Fatalf("altered, unscoped or overlay source %s", file.name)
				}
			}
		})
	}
}

func TestPrepareFixtureDeniesUnsafeSource(t *testing.T) {
	for _, tc := range []struct {
		name  string
		data  []byte
		extra bool
	}{
		{"missing-schema-marker", []byte("SELECT 1;"), false},
		{"no-creation", []byte("SELECT '__SCHEMA__';"), false},
		{"double-create", []byte("CREATE SCHEMA __SCHEMA__; CREATE SCHEMA __SCHEMA__;"), false},
		{"extra-entry", []byte("CREATE SCHEMA __SCHEMA__;"), true},
		{"oversized", []byte("CREATE SCHEMA __SCHEMA__;" + strings.Repeat(" ", maxFixtureSQL)), false},
		{"invalid-utf8", append([]byte("CREATE SCHEMA __SCHEMA__;"), 0xff), false},
		{"nul", append([]byte("CREATE SCHEMA __SCHEMA__;"), 0), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "services", "dsh", "database", "schema")
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "00_marketplace.sql"), tc.data, 0600); err != nil {
				t.Fatal(err)
			}
			if tc.extra {
				if err := os.WriteFile(filepath.Join(dir, "extra.txt"), []byte("x"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := prepareFixture("dsh", "dsh_test_fixture", dir); err == nil {
				t.Fatal("unsafe source accepted")
			}
		})
	}
	for _, schema := range []string{"dsh_test_", "dsh", "identity_test_fixture", "dsh_test_a;drop"} {
		if _, err := prepareFixture("dsh", schema, "../../../database/schema"); err == nil {
			t.Fatalf("unsafe namespace %s", schema)
		}
	}
}

func TestPrepareFixtureDeniesRedirectedSource(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "services", "dsh", "database", "schema")
	if err := os.MkdirAll(filepath.Dir(dir), 0700); err != nil {
		t.Fatal(err)
	}
	other := t.TempDir()
	if err := os.WriteFile(filepath.Join(other, "00_marketplace.sql"), []byte("CREATE SCHEMA __SCHEMA__;"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(other, dir); err != nil {
		t.Skip("symlink creation not available on this host")
	}
	if _, err := prepareFixture("dsh", "dsh_test_fixture", dir); err == nil {
		t.Fatal("redirected directory accepted")
	}
}

func TestPrepareFixtureRejectsOverlayAndLaterNamespaceCreation(t *testing.T) {
	for _, tc := range []struct {
		name  string
		first string
		later string
	}{
		{"overlay", "CREATE SCHEMA IF NOT EXISTS __SCHEMA__;", ""},
		{"later-creation", "CREATE SCHEMA __SCHEMA__;", "CREATE SCHEMA __SCHEMA__;"},
		{"later-overlay", "CREATE SCHEMA __SCHEMA__;", "CREATE SCHEMA IF NOT EXISTS __SCHEMA__;"},
		{"later-unscoped", "CREATE SCHEMA __SCHEMA__;", "SELECT 1;"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "services", "dsh", "database", "schema")
			if err := os.MkdirAll(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "00_marketplace.sql"), []byte(tc.first), 0600); err != nil {
				t.Fatal(err)
			}
			if tc.later != "" {
				if err := os.WriteFile(filepath.Join(dir, "10_catalog.sql"), []byte(tc.later), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if _, err := prepareFixture("dsh", "dsh_test_fixture", dir); err == nil {
				t.Fatal("invalid fixture admitted")
			}
		})
	}
}

func TestFixturePrincipalFollowsOwner(t *testing.T) {
	for _, tc := range []struct {
		owner, database, role string
		allow                 bool
	}{
		{"identity", "orderability_agent02", "bthwani_agent02", false},
		{"identity", "refoundation_captain_agent02", "bt_cap_s02", false},
		{"identity", "merchant_agent01", "bthwani_session01", false},
		{"dsh", "orderability_agent02", "bthwani_agent02", false},
		{"dsh", "bthwani_dsh_orderability_test", "bthwani_dsh_orderability_owner", true},
		{"dsh", "refoundation_captain_agent02", "bt_cap_s02", false},
		{"dsh", "bthwani_dsh_captain_test", "bthwani_dsh_captain_owner", true},
		{"dsh", "merchant_agent01", "bthwani_session01", false},
		{"dsh", "bthwani_dsh_merchant_test", "bthwani_dsh_merchant_owner", true},
		{"identity", "bthwani_identity_joined_test", "bthwani_identity_joined_owner", true},
		{"dsh", "bthwani_identity_joined_test", "bthwani_identity_joined_owner", false},
		{"identity", "bthwani_identity_joined_test", "bthwani_agent02", false},
		{"identity", "bthwani_identity_dev", "bthwani_identity_runtime", false},
		{"wlt", "bthwani_identity_joined_test", "bthwani_identity_joined_owner", false},
	} {
		if got := fixturePrincipalAllowed(tc.owner, tc.database, tc.role); got != tc.allow {
			t.Errorf("%s/%s/%s: got %t want %t", tc.owner, tc.database, tc.role, got, tc.allow)
		}
	}
}

func TestJoinedIdentityDSNAdmission(t *testing.T) {
	password := strings.Repeat("a", 64)
	valid := "postgres://bthwani_identity_joined_owner:" + password + "@127.0.0.1:5432/bthwani_identity_joined_test?sslmode=disable"
	if !admittedJoinedIdentityDSN(valid) {
		t.Fatal("canonical joined Identity connection denied")
	}
	for _, invalid := range []string{
		"", strings.Replace(valid, "bthwani_identity_joined_owner", "bthwani_agent02", 1),
		strings.Replace(valid, "/bthwani_identity_joined_test?", "/orderability_agent02?", 1),
		strings.Replace(valid, "127.0.0.1", "192.0.2.1", 1),
		strings.Replace(valid, password, "short", 1),
		valid + "&host=external", valid + "#fragment", valid + "&sslmode=disable",
	} {
		if admittedJoinedIdentityDSN(invalid) {
			t.Fatal("foreign or malformed joined Identity connection admitted")
		}
	}
}

func TestFixtureLoginRequiresExactLocalOwner(t *testing.T) {
	for _, tc := range []struct {
		name  string
		login fixtureLogin
		want  bool
	}{
		{"exact regression", fixtureLogin{"bthwani_dsh_regression_test", "bthwani_dsh_regression_owner", "bthwani_dsh_regression_owner", true}, true},
		{"assumed role", fixtureLogin{"bthwani_dsh_regression_test", "bthwani_dsh_regression_owner", "other", true}, false},
		{"nonlocal or elevated", fixtureLogin{"bthwani_dsh_regression_test", "bthwani_dsh_regression_owner", "bthwani_dsh_regression_owner", false}, false},
		{"wrong database", fixtureLogin{"bthwani_dsh_merchant_test", "bthwani_dsh_regression_owner", "bthwani_dsh_regression_owner", true}, false},
		{"wrong role", fixtureLogin{"bthwani_dsh_regression_test", "other", "other", true}, false},
		{"empty proof", fixtureLogin{}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.login.matches("bthwani_dsh_regression_test", "bthwani_dsh_regression_owner"); got != tc.want {
				t.Fatalf("regression admission: got %t want %t", got, tc.want)
			}
		})
	}
}
