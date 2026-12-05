package discovery

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeavailability"
	"github.com/lib/pq"
)

// These tests only run under the native CI fixture runner, which explicitly
// creates the two disposable databases in a network-disabled container.
func requireDiscoveryBoundaryFixture(t *testing.T) {
	t.Helper()
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || os.Getenv("DSH_TEST_SEED_BOUNDARY") != "true" {
		t.Skip("requires explicitly disposable DSH boundary fixture")
	}
	_ = newDiscoveryTestOwner(t)
}

func proveBoundaryFixturePrincipal(t *testing.T, db *sql.DB, name, role string) {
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

func TestOwnerBackedSyntheticImportDeniesAlternateDatabase(t *testing.T) {
	requireDiscoveryBoundaryFixture(t)
	for _, database := range []string{"bthwani_dsh_boundary_fixture", "bthwani_dsh_dev"} {
		t.Run(database, func(t *testing.T) {
			role := "bthwani_dsh_regression_owner"
			if database == storeavailability.DevelopmentDatabase {
				role = "bthwani_dsh_owner"
			}
			t.Setenv("REF_POSTGRES_DB", database)
			t.Setenv("REF_POSTGRES_USER", role)
			db, err := OpenFromEnvironment()
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			proveBoundaryFixturePrincipal(t, db, database, role)
			owner, err := New(db, "dsh_test_seed_boundary")
			if err != nil {
				t.Fatal(err)
			}
			readback := func() [2]int64 {
				t.Helper()
				var counts [2]int64
				if err := owner.DB.QueryRowContext(t.Context(), "SELECT revision,(SELECT count(*) FROM "+pq.QuoteIdentifier(owner.Schema)+".stores) FROM "+pq.QuoteIdentifier(owner.Schema)+".public_revision WHERE singleton").Scan(&counts[0], &counts[1]); err != nil {
					t.Fatal(err)
				}
				return counts
			}
			before := readback()
			err = owner.ImportSynthetic(t.Context())
			if after := readback(); after != before {
				t.Fatalf("alternate fixture changed: %v -> %v", before, after)
			}
			if err == nil || !strings.Contains(err.Error(), "outside the isolated DSH owner database") {
				t.Fatalf("alternate import not denied: %v", err)
			}
		})
	}
}

func TestOwnerBackedPersistentSyntheticRegistrationSeed(t *testing.T) {
	requireDiscoveryBoundaryFixture(t)
	t.Setenv("REF_POSTGRES_DB", storeavailability.DevelopmentDatabase)
	t.Setenv("REF_POSTGRES_USER", "bthwani_dsh_owner")
	t.Setenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION", "false")
	db, err := OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	proveBoundaryFixturePrincipal(t, db, storeavailability.DevelopmentDatabase, "bthwani_dsh_owner")
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	// Apply the same complete, least-privilege ACL as the serving owner.
	// The isolated CI fixture owns this fresh database and uses the original
	// access source; no test-only broad grants or duplicated function inventory.
	acl, err := os.ReadFile(filepath.Join(filepath.Dir(discoveryBaselineDirectory()), "access", "00_runtime.sql"))
	if err != nil {
		t.Fatal(err)
	}
	admitRuntime := func(t *testing.T, owner *Owner) {
		t.Helper()
		var executable bool
		checkExecute := func(want bool) {
			t.Helper()
			if err := db.QueryRowContext(ctx, "SELECT pg_catalog.has_function_privilege($1,$2,'EXECUTE')",
				storeavailability.DevelopmentRuntimeRole, pq.QuoteIdentifier(owner.Schema)+".valid_actor_id(text)").Scan(&executable); err != nil || executable != want {
				t.Fatalf("actor validator runtime EXECUTE = %v, want %v: %v", executable, want, err)
			}
		}
		checkExecute(false)
		if _, err := db.ExecContext(ctx, strings.ReplaceAll(string(acl), "__SCHEMA__", owner.Schema)); err != nil {
			t.Fatalf("canonical development runtime ACL: %v", err)
		}
		checkExecute(true)
		// Orders are not writable by the serving role until the actual
		// checkout and preparation command admission is implemented.
		for _, relation := range []string{"orders", "order_transitions", "order_stage_target_versions"} {
			for _, privilege := range []string{"SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"} {
				var allowed bool
				err := db.QueryRowContext(ctx, "SELECT pg_catalog.has_table_privilege($1,$2,$3)", storeavailability.DevelopmentRuntimeRole, pq.QuoteIdentifier(owner.Schema)+"."+relation, privilege).Scan(&allowed)
				if err != nil || allowed != (privilege == "SELECT") {
					t.Fatalf("unexpected Order runtime %s %s = %t, error %v", relation, privilege, allowed, err)
				}
			}
		}
		var canDelete bool
		if err := db.QueryRowContext(ctx, "SELECT pg_catalog.has_table_privilege($1,$2,'DELETE')",
			storeavailability.DevelopmentRuntimeRole, pq.QuoteIdentifier(owner.Schema)+".store_registration_policy_commands").Scan(&canDelete); err != nil || canDelete {
			t.Fatalf("runtime can delete immutable registration commands: %v, err=%v", canDelete, err)
		}
	}
	owner, err := New(db, fmt.Sprintf("dsh_test_registration_seed_%x", time.Now().UnixNano()))
	if err != nil {
		t.Fatal(err)
	}
	if err = owner.BootstrapFresh(ctx, discoveryBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		"INSERT INTO " + owner.Schema + ".service_cities(id,active,timezone_name) VALUES('sanaa',true,'Asia/Aden')",
		"INSERT INTO " + owner.Schema + ".verticals(id,active) VALUES('grocery',true)",
		"INSERT INTO " + owner.Schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES('retained-store','retained-merchant','sanaa','grocery','DIRECT','Retained store',true)",
	} {
		if _, err = db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	admitRuntime(t, owner)
	grants, err := storeavailability.NewPostgresStoreGrants(db, owner.Schema)
	if err != nil {
		t.Fatal(err)
	}
	registrar, err := storeavailability.NewMerchantStoreRegistrar(seedTestIdentity{}, grants)
	if err != nil {
		t.Fatal(err)
	}
	_, err = registrar.ApplyRegistrationPolicy(ctx, "operator-retained-proof", storeavailability.StoreRegistrationPolicyChange{
		CityID: "sanaa", Relation: "DIRECT", OperationID: "retained-disabled-direct",
		ExpectedVersion: 0, Enabled: false, TermsVersion: "retained-terms-v1",
		TermsText: "Retained operator terms", Reason: "Retained disabled decision",
	})
	if err != nil {
		t.Fatal(err)
	}
	runSeed := func(schema, user, database, isolated string) error {
		cmd := exec.CommandContext(ctx, "/agent02/bin/dsh", "-mode", "isolated-seed", "-seed-profile", "development-registration")
		cmd.Env = append(os.Environ(), "REF_POSTGRES_USER="+user, "REF_POSTGRES_DB="+database,
			"DSH_DB_SCHEMA="+schema, "BTHWANI_ISOLATED_TEST_MODE="+isolated)
		output, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("seed command: %w: %s", err, output)
		}
		if !strings.Contains(string(output), "DSH_ISOLATED_OWNER_IMPORT_PASS") {
			return errors.New("seed did not report success")
		}
		return nil
	}
	// Real CLI and two dedicated-runtime connections race for the same missing
	// policy. Both complete without overwriting the existing disabled policy.
	results := make(chan error, 2)
	for range 2 {
		go func() { results <- runSeed(owner.Schema, "bthwani_dsh_runtime", "bthwani_dsh_dev", "true") }()
	}
	for range 2 {
		if err = <-results; err != nil {
			t.Fatal(err)
		}
	}
	if err = runSeed(owner.Schema, "bthwani_dsh_runtime", "bthwani_dsh_dev", "true"); err != nil {
		t.Fatalf("repeat: %v", err)
	}
	for _, tc := range []struct{ user, database, isolated string }{
		{"bthwani_dsh_regression_owner", "bthwani_dsh_dev", "true"},
		{"bthwani_dsh_owner", "bthwani_dsh_dev", "true"},
		{"bthwani_dsh_runtime", "bthwani_dsh_dev", "false"},
		{"bthwani_dsh_regression_owner", "bthwani_dsh_regression_test", "true"},
	} {
		if err = runSeed(owner.Schema, tc.user, tc.database, tc.isolated); err == nil {
			t.Fatalf("unsafe seed accepted: %+v", tc)
		}
	}
	direct, err := registrar.ReadRegistrationPolicy(ctx, "sanaa", "DIRECT")
	if err != nil || direct.Version != 1 || direct.Enabled || direct.TermsVersion != "retained-terms-v1" || direct.TermsText != "Retained operator terms" || direct.ChangedByActor != "operator-retained-proof" {
		t.Fatalf("operator policy changed: %+v %v", direct, err)
	}
	market, err := registrar.ReadRegistrationPolicy(ctx, "sanaa", "MARKETPLACE")
	if err != nil || market.Version != 1 || !market.Enabled || market.TermsVersion != "dev-merchant-terms-v1" {
		t.Fatalf("missing policy not seeded: %+v %v", market, err)
	}
	q := "SELECT (SELECT count(*) FROM " + owner.Schema + ".store_registration_policies),(SELECT count(*) FROM " + owner.Schema + ".store_registration_terms),(SELECT count(*) FROM " + owner.Schema + ".store_registration_policy_commands),(SELECT count(*) FROM " + owner.Schema + ".stores WHERE id='retained-store' AND owner_actor_id='retained-merchant' AND name='Retained store' AND published),(SELECT count(*) FROM " + owner.Schema + ".stores),(SELECT count(*) FROM " + owner.Schema + ".store_registration_commands)"
	var policies, terms, audit, retained, stores, registrations int
	if err = db.QueryRowContext(ctx, q).Scan(&policies, &terms, &audit, &retained, &stores, &registrations); err != nil {
		t.Fatal(err)
	}
	if policies != 2 || terms != 2 || audit != 2 || retained != 1 || stores != 1 || registrations != 0 {
		t.Fatalf("durable missing-only result: policies=%d terms=%d audit=%d retained=%d stores=%d registrations=%d", policies, terms, audit, retained, stores, registrations)
	}
	// A missing row with existing policy-command history is corruption, not a
	// first-time seed. Never recreate it or add a new command.
	if _, err = db.ExecContext(ctx, "DELETE FROM "+owner.Schema+".store_registration_policies WHERE relation='MARKETPLACE' AND city_id='sanaa'"); err != nil {
		t.Fatal(err)
	}
	if err = runSeed(owner.Schema, "bthwani_dsh_runtime", "bthwani_dsh_dev", "true"); err == nil {
		t.Fatal("seed recreated a policy with existing history")
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+owner.Schema+".store_registration_policies").Scan(&policies); err != nil || policies != 1 {
		t.Fatalf("inconsistent policy was recreated: %d %v", policies, err)
	}
	t.Run("all-missing", func(t *testing.T) {
		empty, err := New(db, fmt.Sprintf("dsh_test_registration_empty_%x", time.Now().UnixNano()))
		if err != nil {
			t.Fatal(err)
		}
		if err = empty.BootstrapFresh(ctx, discoveryBaselineDirectory()); err != nil {
			t.Fatal(err)
		}
		execSQL := func(query string) {
			t.Helper()
			if _, err := db.ExecContext(ctx, query); err != nil {
				t.Fatal(err)
			}
		}
		schema := empty.Schema
		admitRuntime(t, empty)
		execSQL("INSERT INTO " + schema + ".service_cities(id,active,timezone_name) VALUES('sanaa',true,'Asia/Aden')")
		execSQL("INSERT INTO " + schema + ".verticals(id,active) VALUES('grocery',false)")
		check := func(wantPolicies, wantTerms, wantAudit int) {
			t.Helper()
			var policies, terms, audit int
			q := "SELECT (SELECT count(*) FROM " + schema + ".store_registration_policies WHERE enabled AND version=1),(SELECT count(*) FROM " + schema + ".store_registration_terms),(SELECT count(*) FROM " + schema + ".store_registration_policy_commands)"
			if err := db.QueryRowContext(ctx, q).Scan(&policies, &terms, &audit); err != nil || policies != wantPolicies || terms != wantTerms || audit != wantAudit {
				t.Fatalf("all-missing seed readback: %d:%d:%d, err=%v", policies, terms, audit, err)
			}
		}
		seed := func() error { return runSeed(schema, "bthwani_dsh_runtime", "bthwani_dsh_dev", "true") }
		if err := seed(); err == nil {
			t.Fatal("inactive reference data admitted")
		}
		check(0, 0, 0)
		execSQL("UPDATE " + schema + ".verticals SET active=true WHERE id='grocery'")
		for range 2 {
			if err := seed(); err != nil {
				t.Fatal(err)
			}
			check(2, 1, 2)
		}
	})
	t.Log("PERSISTENT_SYNTHETIC_REGISTRATION_SEED_PASS")
}
