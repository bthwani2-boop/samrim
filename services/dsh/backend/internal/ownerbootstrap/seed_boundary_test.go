package ownerbootstrap

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"github.com/lib/pq"
)

func TestOwnerBackedSyntheticImportDeniesAlternateDatabase(t *testing.T) {
	testfixture.RequireRegressionBoundaryFixture(t)
	for _, database := range []string{"bthwani_dsh_boundary_fixture", "bthwani_dsh_dev"} {
		t.Run(database, func(t *testing.T) {
			role := "bthwani_dsh_regression_owner"
			if database == ownerschema.DevelopmentDatabase {
				role = "bthwani_dsh_owner"
			}
			t.Setenv("REF_POSTGRES_DB", database)
			t.Setenv("REF_POSTGRES_USER", role)
			db, err := ownerschema.OpenFromEnvironment()
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			testfixture.ProveBoundaryFixturePrincipal(t, db, database, role)
			const schema = "dsh_test_seed_boundary"
			readback := func() [2]int64 {
				t.Helper()
				var counts [2]int64
				if err := db.QueryRowContext(t.Context(), "SELECT revision,(SELECT count(*) FROM "+pq.QuoteIdentifier(schema)+".stores) FROM "+pq.QuoteIdentifier(schema)+".public_revision WHERE singleton").Scan(&counts[0], &counts[1]); err != nil {
					t.Fatal(err)
				}
				return counts
			}
			before := readback()
			err = ImportSynthetic(t.Context(), db, schema)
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
	testfixture.RequireRegressionBoundaryFixture(t)
	t.Setenv("REF_POSTGRES_DB", ownerschema.DevelopmentDatabase)
	t.Setenv("REF_POSTGRES_USER", "bthwani_dsh_owner")
	t.Setenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION", "false")
	db, err := ownerschema.OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	testfixture.ProveBoundaryFixturePrincipal(t, db, ownerschema.DevelopmentDatabase, "bthwani_dsh_owner")
	ctx, cancel := context.WithTimeout(t.Context(), 40*time.Second)
	defer cancel()
	// Apply the same complete, least-privilege ACL as the serving owner.
	// The isolated CI fixture owns this fresh database and uses the original
	// access source; no test-only broad grants or duplicated function inventory.
	acl, err := os.ReadFile(filepath.Join(filepath.Dir(testfixture.DSHBaselineDirectory()), "access", "00_runtime.sql"))
	if err != nil {
		t.Fatal(err)
	}
	admitRuntime := func(t *testing.T, schema string) {
		t.Helper()
		var executable bool
		checkExecute := func(want bool) {
			t.Helper()
			if err := db.QueryRowContext(ctx, "SELECT pg_catalog.has_function_privilege($1,$2,'EXECUTE')",
				ownerschema.DevelopmentRuntimeRole, pq.QuoteIdentifier(schema)+".valid_actor_id(text)").Scan(&executable); err != nil || executable != want {
				t.Fatalf("actor validator runtime EXECUTE = %v, want %v: %v", executable, want, err)
			}
		}
		checkExecute(false)
		if _, err := db.ExecContext(ctx, strings.ReplaceAll(string(acl), "__SCHEMA__", schema)); err != nil {
			t.Fatalf("canonical development runtime ACL: %v", err)
		}
		checkExecute(true)
		// Orders are not writable by the serving role until the actual
		// checkout and preparation command admission is implemented.
		for _, relation := range []string{"orders", "order_transitions", "order_stage_target_versions"} {
			for _, privilege := range []string{"SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"} {
				var allowed bool
				err := db.QueryRowContext(ctx, "SELECT pg_catalog.has_table_privilege($1,$2,$3)", ownerschema.DevelopmentRuntimeRole, pq.QuoteIdentifier(schema)+"."+relation, privilege).Scan(&allowed)
				if err != nil || allowed != (privilege == "SELECT") {
					t.Fatalf("unexpected Order runtime %s %s = %t, error %v", relation, privilege, allowed, err)
				}
			}
		}
		var canDelete bool
		if err := db.QueryRowContext(ctx, "SELECT pg_catalog.has_table_privilege($1,$2,'DELETE')",
			ownerschema.DevelopmentRuntimeRole, pq.QuoteIdentifier(schema)+".store_registration_policy_commands").Scan(&canDelete); err != nil || canDelete {
			t.Fatalf("runtime can delete immutable registration commands: %v, err=%v", canDelete, err)
		}
		for _, relation := range []string{
			"store_captain_invitations", "store_captain_invitation_outcomes", "store_captain_memberships",
			"store_captain_membership_audit", "dispatch_offers", "dispatch_offer_outcomes",
			"delivery_assignments", "delivery_assignment_releases", "store_handoff_confirmations",
			"captain_pickup_completions", "order_delivery_outcomes", "order_customer_pickups",
		} {
			var readable, insertable, deletable, truncatable bool
			err := db.QueryRowContext(ctx, `SELECT
				pg_catalog.has_table_privilege($1,$2,'SELECT'),
				pg_catalog.has_table_privilege($1,$2,'INSERT'),
				pg_catalog.has_table_privilege($1,$2,'DELETE'),
				pg_catalog.has_table_privilege($1,$2,'TRUNCATE')`,
				ownerschema.DevelopmentRuntimeRole, pq.QuoteIdentifier(schema)+"."+relation).
				Scan(&readable, &insertable, &deletable, &truncatable)
			if err != nil || !readable || !insertable || deletable || truncatable {
				t.Fatalf("unexpected dispatch runtime ACL for %s: select=%t insert=%t delete=%t truncate=%t err=%v",
					relation, readable, insertable, deletable, truncatable, err)
			}
		}
		for _, column := range []string{"status", "version", "source_invitation_id", "changed_by_actor_id", "change_reason", "updated_at"} {
			var allowed bool
			err := db.QueryRowContext(ctx, "SELECT pg_catalog.has_column_privilege($1,$2,$3,'UPDATE')",
				ownerschema.DevelopmentRuntimeRole, pq.QuoteIdentifier(schema)+".store_captain_memberships", column).Scan(&allowed)
			if err != nil || !allowed {
				t.Fatalf("membership lifecycle UPDATE %s not admitted: %t err=%v", column, allowed, err)
			}
		}
		for _, signature := range []string{
			"captain_standing_lock_key(text)", "captain_standing_for_eligibility(text)",
			"captain_standing_blocked(text)", "invite_store_captain(text,text,text,text,text,text,timestamp with time zone)",
			"settle_expired_store_captain_invitations(text,text)", "decide_store_captain_invitation(text,text,text,text)",
			"change_store_captain_membership(text,text,bigint,text,text,text,text)",
			"require_approved_platform_captain(text)",
			"issue_dispatch_offer(text,text,text,text,text,timestamp with time zone)",
			"accept_dispatch_offer(text,text,text,text)", "decline_dispatch_offer(text,text,text)",
			"release_delivery_assignment(text,text,text,text)", "confirm_store_handoff(text,text,text,text,text,integer)",
			"complete_captain_pickup(text,text,text,text)", "record_delivery_outcome(text,text,text,text,text,text)",
			"complete_customer_pickup(text,text,text,text,text,text)",
		} {
			var allowed bool
			err := db.QueryRowContext(ctx, "SELECT pg_catalog.has_function_privilege($1,$2,'EXECUTE')",
				ownerschema.DevelopmentRuntimeRole, pq.QuoteIdentifier(schema)+"."+signature).Scan(&allowed)
			if err != nil || !allowed {
				t.Fatalf("runtime cannot execute admitted DSH command %s: %t err=%v", signature, allowed, err)
			}
		}
	}
	schema := fmt.Sprintf("dsh_test_registration_seed_%x", time.Now().UnixNano())
	if err = BootstrapFresh(ctx, db, schema, testfixture.DSHBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{
		"INSERT INTO " + schema + ".service_cities(id,active,timezone_name) VALUES('sanaa',true,'Asia/Aden')",
		"INSERT INTO " + schema + ".verticals(id,active) VALUES('grocery',true)",
		"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES('retained-store','retained-merchant','sanaa','grocery','DIRECT','Retained store',true)",
	} {
		if _, err = db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	admitRuntime(t, schema)
	policySource, err := policies.NewPostgresPolicySource(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	_, err = policySource.ApplyRegistrationPolicy(ctx, "operator-retained-proof", policies.StoreRegistrationPolicyChange{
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
		go func() { results <- runSeed(schema, "bthwani_dsh_runtime", "bthwani_dsh_dev", "true") }()
	}
	for range 2 {
		if err = <-results; err != nil {
			t.Fatal(err)
		}
	}
	if err = runSeed(schema, "bthwani_dsh_runtime", "bthwani_dsh_dev", "true"); err != nil {
		t.Fatalf("repeat: %v", err)
	}
	for _, tc := range []struct{ user, database, isolated string }{
		{"bthwani_dsh_regression_owner", "bthwani_dsh_dev", "true"},
		{"bthwani_dsh_owner", "bthwani_dsh_dev", "true"},
		{"bthwani_dsh_runtime", "bthwani_dsh_dev", "false"},
		{"bthwani_dsh_regression_owner", "bthwani_dsh_regression_test", "true"},
	} {
		if err = runSeed(schema, tc.user, tc.database, tc.isolated); err == nil {
			t.Fatalf("unsafe seed accepted: %+v", tc)
		}
	}
	direct, err := policySource.ReadRegistrationPolicy(ctx, "sanaa", "DIRECT")
	if err != nil || direct.Version != 1 || direct.Enabled || direct.TermsVersion != "retained-terms-v1" || direct.TermsText != "Retained operator terms" || direct.ChangedByActor != "operator-retained-proof" {
		t.Fatalf("operator policy changed: %+v %v", direct, err)
	}
	market, err := policySource.ReadRegistrationPolicy(ctx, "sanaa", "MARKETPLACE")
	if err != nil || market.Version != 1 || !market.Enabled || market.TermsVersion != "dev-merchant-terms-v1" {
		t.Fatalf("missing policy not seeded: %+v %v", market, err)
	}
	q := "SELECT (SELECT count(*) FROM " + schema + ".store_registration_policies),(SELECT count(*) FROM " + schema + ".store_registration_terms),(SELECT count(*) FROM " + schema + ".store_registration_policy_commands),(SELECT count(*) FROM " + schema + ".stores WHERE id='retained-store' AND owner_actor_id='retained-merchant' AND name='Retained store' AND published),(SELECT count(*) FROM " + schema + ".stores),(SELECT count(*) FROM " + schema + ".store_registration_commands)"
	var policies, terms, audit, retained, stores, registrations int
	if err = db.QueryRowContext(ctx, q).Scan(&policies, &terms, &audit, &retained, &stores, &registrations); err != nil {
		t.Fatal(err)
	}
	if policies != 2 || terms != 2 || audit != 2 || retained != 1 || stores != 1 || registrations != 0 {
		t.Fatalf("durable missing-only result: policies=%d terms=%d audit=%d retained=%d stores=%d registrations=%d", policies, terms, audit, retained, stores, registrations)
	}
	// A missing row with existing policy-command history is corruption, not a
	// first-time seed. Never recreate it or add a new command.
	if _, err = db.ExecContext(ctx, "DELETE FROM "+schema+".store_registration_policies WHERE relation='MARKETPLACE' AND city_id='sanaa'"); err != nil {
		t.Fatal(err)
	}
	if err = runSeed(schema, "bthwani_dsh_runtime", "bthwani_dsh_dev", "true"); err == nil {
		t.Fatal("seed recreated a policy with existing history")
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_registration_policies").Scan(&policies); err != nil || policies != 1 {
		t.Fatalf("inconsistent policy was recreated: %d %v", policies, err)
	}
	t.Run("all-missing", func(t *testing.T) {
		schema := fmt.Sprintf("dsh_test_registration_empty_%x", time.Now().UnixNano())
		if err = BootstrapFresh(ctx, db, schema, testfixture.DSHBaselineDirectory()); err != nil {
			t.Fatal(err)
		}
		execSQL := func(query string) {
			t.Helper()
			if _, err := db.ExecContext(ctx, query); err != nil {
				t.Fatal(err)
			}
		}
		admitRuntime(t, schema)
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
