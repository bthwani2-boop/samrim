package ownerbootstrap

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/stores"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"github.com/lib/pq"
)

func TestFreshBaselineDeniedWithoutIsolatedOwnerOrCanonicalDirectory(t *testing.T) {
	db, err := sql.Open("postgres", "host=127.0.0.1 port=1 user=unused dbname=unused sslmode=disable connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, tc := range []struct{ schema, enabled string }{
		{"public", "true"},
		{"dsh", "true"},
		{"identity_test_fake", "true"},
		{"dsh_test_", "true"},
		{"dsh_test_new", "false"},
	} {
		t.Run(tc.schema+"_"+tc.enabled, func(t *testing.T) {
			t.Setenv("BTHWANI_ISOLATED_TEST_MODE", tc.enabled)
			if err := BootstrapFresh(context.Background(), db, tc.schema, filepath.Join("database", "schema")); err == nil ||
				!strings.Contains(err.Error(), "requires an isolated owner") {
				t.Fatalf("unsafe fresh bootstrap was not rejected before SQL execution: %v", err)
			}
		})
	}
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	schema := "dsh_test_good"
	for _, dir := range []string{"database/migrations", "database/other", "schema", ".", "/app/database/schema"} {
		if err := BootstrapFresh(context.Background(), db, schema, dir); err == nil ||
			!strings.Contains(err.Error(), "owner database/schema") {
			t.Fatalf("unsafe source directory %s was accepted: %v", dir, err)
		}
	}
}

func TestFreshBaselineRejectsModifiedSourceBeforeDatabase(t *testing.T) {
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	db, err := sql.Open("postgres", "host=127.0.0.1 port=1 user=unused dbname=unused sslmode=disable connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	schema := fmt.Sprintf("dsh_test_failed_%x", time.Now().UnixNano())
	source := filepath.Join("..", "..", "..", "database", "schema")
	t.Run("reviewed source inventory", func(t *testing.T) {
		entries, err := os.ReadDir(source)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != len(reviewedFreshBaseline) {
			t.Fatalf("baseline inventory: %d actual, %d reviewed", len(entries), len(reviewedFreshBaseline))
		}
		for _, entry := range entries {
			data, err := os.ReadFile(filepath.Join(source, entry.Name()))
			if err != nil {
				t.Fatal(err)
			}
			if digest := fmt.Sprintf("%x", sha256.Sum256(data)); reviewedFreshBaseline[entry.Name()] != digest {
				t.Errorf("unreviewed source %s: actual %s reviewed %s", entry.Name(), digest, reviewedFreshBaseline[entry.Name()])
			}
		}
	})
	fixture := filepath.Join(t.TempDir(), "services", "dsh", "database", "schema")
	if err := os.MkdirAll(fixture, 0o700); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(source)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		data, err := os.ReadFile(filepath.Join(source, entry.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if entry.Name() == "60_employees.sql" {
			data = append(data, []byte("\nSELECT missing_column FROM nonexistent_dsh_table;\n")...)
		}
		if err := os.WriteFile(filepath.Join(fixture, entry.Name()), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	if err := BootstrapFresh(ctx, db, schema, fixture); err == nil ||
		!strings.Contains(err.Error(), "unreviewed DSH baseline bytes") {
		t.Fatalf("modified source was not rejected before database access: %v", err)
	}
}

func TestOwnerBootstrapFreshRollsBackIncompleteSchema(t *testing.T) {
	db, schema := testfixture.OpenRegressionOwner(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	files := []freshBaselineSource{
		{name: "first.sql", sql: "CREATE SCHEMA " + schema},
		{name: "failing.sql", sql: "SELECT missing_column FROM nonexistent_dsh_table"},
	}
	if err := applyFreshBaseline(ctx, db, schema, files); err == nil || !strings.Contains(err.Error(), "failing.sql") {
		t.Fatalf("expected transaction failure: %v", err)
	}
	var exists bool
	if err := db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1)", schema).Scan(&exists); err != nil || exists {
		t.Fatalf("partial schema persisted: %t %v", exists, err)
	}
	// A failed transaction must not poison a subsequent genuine bootstrap.
	if err := BootstrapFresh(ctx, db, schema, testfixture.DSHBaselineDirectory()); err != nil {
		t.Fatalf("fresh retry after rollback: %v", err)
	}
	var revision int64
	if err := db.QueryRowContext(ctx, "SELECT revision FROM "+schema+".public_revision WHERE singleton").Scan(&revision); err != nil || revision != 0 {
		t.Fatalf("recovery revision %d %v", revision, err)
	}
}

func TestOwnerBootstrapFreshInstallsRealDSHAndRefusesReapply(t *testing.T) {
	db, schema := testfixture.OpenRegressionOwner(t)
	ctx := t.Context()
	if err := BootstrapFresh(ctx, db, schema, testfixture.DSHBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	if err := ImportSynthetic(ctx, db, schema); err != nil {
		t.Fatal(err)
	}
	check := func() {
		t.Helper()
		var count int
		var revision int64
		q := "SELECT (SELECT count(*) FROM " + schema + ".stores),(SELECT revision FROM " + schema + ".public_revision WHERE singleton)"
		if err := db.QueryRowContext(ctx, q).Scan(&count, &revision); err != nil || count != 6 || revision != 1 {
			t.Fatalf("wrong retained data %d/%d %v", count, revision, err)
		}
	}
	check()
	if err := BootstrapFresh(ctx, db, schema, testfixture.DSHBaselineDirectory()); err == nil || !strings.Contains(err.Error(), "refuses an existing schema") {
		t.Fatalf("existing owner accepted: %v", err)
	}
	check()
	t.Run("synthetic-registration-once", verifyFreshSyntheticRegistration)
}

func TestOwnerBackedCaptainStandingFreshBaseline(t *testing.T) {
	db, schema := testfixture.OpenRegressionOwner(t)
	check := func(want bool) {
		t.Helper()
		for _, table := range []string{"captain_standing", "captain_standing_commands", "captain_standing_audit"} {
			var exists bool
			if err := db.QueryRowContext(t.Context(), "SELECT pg_catalog.to_regclass($1) IS NOT NULL", schema+"."+table).Scan(&exists); err != nil || exists != want {
				t.Fatalf("table %s exists=%t want=%t err=%v", table, exists, want, err)
			}
		}
	}
	check(false)
	if err := BootstrapFresh(t.Context(), db, schema, testfixture.DSHBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	check(true)
	t.Run("actor representation", func(t *testing.T) {
		ctx := t.Context()
		for _, value := range []string{
			"", "actor-a", strings.Repeat("a", 127), strings.Repeat("a", 128), strings.Repeat("a", 129),
			strings.Repeat("ع", 64), strings.Repeat("ع", 65), strings.Repeat("😀", 32), strings.Repeat("😀", 33),
			" actor", "actor ", "\u00a0actor", "actor\u3000", "a\u0085b", "a\u001fb", "a\u007fb",
			"\ufeffactor", "a b", "e\u0301", "\u00e9", "system:dev-registration-bootstrap",
		} {
			var got bool
			if err := db.QueryRowContext(ctx, "SELECT "+schema+".valid_actor_id($1)", value).Scan(&got); err != nil || got != identityaccess.ValidActorID(value) {
				t.Errorf("SQL/Go actor domain %q: got %t err=%v", value, got, err)
			}
		}
		columns := map[string][]string{
			"service_city_delivery_policy_commands": {"acting_actor_id"},
			"stores":                                {"owner_actor_id"}, "customer_favorite_stores": {"actor_id"},
			"store_profile_commands": {"actor_id"}, "catalog_draft_commands": {"actor_id"},
			"catalog_draft_edit_commands": {"actor_id"}, "catalog_import_runs": {"actor_id"}, "catalog_category_commands": {"actor_id"}, "catalog_vertical_commands": {"actor_id"},
			"catalog_shared_product_commands": {"actor_id"},
			"store_operational_availability":  {"changed_by_actor"}, "store_operational_audit": {"acting_actor_id"},
			"store_operational_limits": {"changed_by_actor"}, "store_operational_limits_audit": {"acting_actor_id"},
			"store_operational_policy_commands": {"acting_actor_id"}, "city_fulfillment_policy_versions": {"acting_actor_id"},
			"store_registration_policies": {"changed_by_actor"}, "store_registration_commands": {"actor_id"},
			"store_registration_policy_commands": {"actor_id"}, "customer_carts": {"actor_id"},
			"checkout_compositions":       {"actor_id"},
			"order_transitions":           {"acting_actor_id"},
			"order_stage_target_versions": {"acting_actor_id"},
			"customer_addresses":          {"actor_id"}, "captain_standing": {"actor_id", "changed_by_actor"},
			"captain_standing_audit": {"acting_actor_id"}, "captain_interest": {"contacted_by_actor"},
			"employees": {"employer_id"}, "employee_registration_audit": {"acting_actor_id"},
			"employee_profile_changes": {"acting_actor_id"}, "actor_notifications": {"recipient_actor_id"},
			"actor_push_devices":                {"actor_id"},
			"store_captain_invitations":         {"captain_actor_id", "invited_by_actor_id"},
			"store_captain_invitation_outcomes": {"acting_actor_id"},
			"store_captain_memberships":         {"captain_actor_id", "changed_by_actor_id"},
			"store_captain_membership_audit":    {"acting_actor_id"},
			"dispatch_offer_outcomes":           {"acting_actor_id"},
			"delivery_assignments":              {"assigned_by_actor_id"},
			"delivery_assignment_releases":      {"released_by_actor_id"},
			"store_handoff_confirmations":       {"confirmed_by_actor_id"},
			"order_customer_pickups":            {"customer_actor_id", "released_by_actor_id"},
		}
		assertDomainCheck := func(table, field, definition string) {
			t.Helper()
			var checked bool
			err := db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class r ON r.oid=c.conrelid JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid=r.oid AND a.attname=$3 WHERE n.nspname=$1 AND r.relname=$2 AND c.contype='c' AND c.convalidated AND c.conkey=ARRAY[a.attnum] AND pg_catalog.pg_get_constraintdef(c.oid)=$4)", schema, table, field, definition).Scan(&checked)
			if err != nil || !checked {
				t.Errorf("missing canonical actor domain %s.%s: %v", table, field, err)
			}
		}
		for table, fields := range columns {
			for _, field := range fields {
				assertDomainCheck(table, field, "CHECK ("+schema+".valid_actor_id("+field+"))")
			}
		}
		assertDomainCheck("actor_push_devices", "actor_role", "CHECK ((actor_role = ANY (ARRAY['customer'::text, 'merchant'::text, 'captain'::text])))")

		// Compare the actual physical actor-bearing inventory, not just a
		// subset of named CHECKs. Child keys inherit admission by exact FK.
		inherited := map[string]string{
			"catalog_import_outcomes.actor_id":                "catalog_import_runs.actor_id",
			"customer_cart_lines.actor_id":                    "customer_carts.actor_id",
			"customer_cart_commands.actor_id":                 "customer_carts.actor_id",
			"checkout_composition_children.actor_id":          "checkout_compositions.actor_id",
			"checkout_intents.actor_id":                       "customer_carts.actor_id",
			"captain_standing_commands.actor_id":              "captain_standing.actor_id",
			"captain_standing_audit.actor_id":                 "captain_standing.actor_id",
			"employee_registration_audit.employer_id":         "employees.employer_id",
			"employee_profile_changes.employer_id":            "employees.employer_id",
			"store_captain_membership_audit.captain_actor_id": "store_captain_memberships.captain_actor_id",
			"dispatch_offers.captain_actor_id":                "captain_standing.actor_id",
			"delivery_assignments.captain_actor_id":           "captain_standing.actor_id",
			"captain_pickup_completions.captain_actor_id":     "captain_standing.actor_id",
			"order_delivery_outcomes.captain_actor_id":        "captain_standing.actor_id",
		}
		expected := map[string]bool{"actor_push_devices.actor_role": true}
		for table, fields := range columns {
			for _, field := range fields {
				expected[table+"."+field] = true
			}
		}
		for child, parent := range inherited {
			expected[child] = true
			a, b := strings.Split(child, "."), strings.Split(parent, ".")
			var checked bool
			err := db.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_class r ON r.oid=c.conrelid JOIN pg_catalog.pg_class p ON p.oid=c.confrelid JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace JOIN pg_catalog.pg_attribute ca ON ca.attrelid=r.oid AND ca.attname=$3 JOIN pg_catalog.pg_attribute pa ON pa.attrelid=p.oid AND pa.attname=$5 WHERE n.nspname=$1 AND p.relnamespace=n.oid AND r.relname=$2 AND p.relname=$4 AND c.contype='f' AND c.convalidated AND c.confkey[array_position(c.conkey,ca.attnum)]=pa.attnum)", schema, a[0], a[1], b[0], b[1]).Scan(&checked)
			if err != nil || !checked {
				t.Errorf("missing actor FK %s -> %s: %v", child, parent, err)
			}
		}
		rows, err := db.QueryContext(ctx, "SELECT r.relname||'.'||a.attname FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class r ON r.oid=a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname=$1 AND r.relkind='r' AND a.attnum>0 AND NOT a.attisdropped AND (a.attname LIKE '%actor%' OR a.attname='employer_id')", schema)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		for rows.Next() {
			var key string
			if err := rows.Scan(&key); err != nil {
				t.Fatal(err)
			}
			if !expected[key] {
				t.Errorf("unaccounted actor column %s", key)
			}
			delete(expected, key)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if len(expected) != 0 {
			t.Errorf("missing actor columns: %v", expected)
		}
		if err := rows.Close(); err != nil {
			t.Fatal(err)
		}

		for _, value := range []string{strings.Repeat("\u0639", 65), "actor ", "a\u0085b"} {
			_, err := db.ExecContext(ctx, "INSERT INTO "+schema+".captain_standing(actor_id,status,changed_by_actor,change_reason) VALUES ($1,'PENDING','operator-proof','synthetic test')", value)
			var rejected *pq.Error
			if !errors.As(err, &rejected) || rejected.Code != "23514" {
				t.Errorf("invalid actor %q was not rejected by CHECK: %v", value, err)
			}
		}
		for _, value := range []string{strings.Repeat("\u0639", 64), "\ufeffactor", "e\u0301", "\u00e9"} {
			if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".captain_standing(actor_id,status,changed_by_actor,change_reason) VALUES ($1,'PENDING','operator-proof','synthetic test')", value); err != nil {
				t.Fatalf("valid actor %q was rejected: %v", value, err)
			}
		}
		var count int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".captain_standing").Scan(&count); err != nil || count != 4 {
			t.Fatalf("actor durable readback count=%d err=%v", count, err)
		}
	})
}

func verifyFreshSyntheticRegistration(t *testing.T) {
	db, schema := testfixture.OpenRegressionOwner(t)
	t.Setenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION", "true")
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	dir := testfixture.DSHBaselineDirectory()
	if err := BootstrapFresh(ctx, db, schema, dir); err != nil {
		t.Fatal(err)
	}
	var policyCount, terms, audit, storeCount int
	check := func() {
		t.Helper()
		q := "SELECT (SELECT count(*) FROM " + schema + ".store_registration_policies WHERE city_id='sanaa' AND enabled AND version=1 AND terms_version='dev-merchant-terms-v1'),(SELECT count(*) FROM " + schema + ".store_registration_terms),(SELECT count(*) FROM " + schema + ".store_registration_policy_commands WHERE actor_id='system:dev-registration-bootstrap'),(SELECT count(*) FROM " + schema + ".stores)"
		if err := db.QueryRowContext(ctx, q).Scan(&policyCount, &terms, &audit, &storeCount); err != nil {
			t.Fatal(err)
		}
		if policyCount != 2 || terms != 1 || audit != 2 || storeCount != 0 {
			t.Fatalf("wrong fresh registration data: %d %d %d %d", policyCount, terms, audit, storeCount)
		}
	}
	check()
	grants, err := stores.NewPostgresRepository(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	registrar, err := stores.NewLifecycle(seedTestIdentity{}, grants)
	if err != nil {
		t.Fatal(err)
	}
	policySource, err := policies.NewPostgresPolicySource(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	options, err := registrar.Options(ctx, "synthetic-test")
	if err != nil || len(options.Choices) != 2 || len(options.Verticals) != 1 || options.Verticals[0] != "grocery" {
		t.Fatalf("owner options: %+v %v", options, err)
	}
	lat, lon := 15.35, 44.2
	for _, choice := range options.Choices {
		input := stores.MerchantRegistrationRequest{OperationID: "registration-proof-" + choice.Relation, Name: "Synthetic " + choice.Relation, CityID: choice.CityID, VerticalID: "grocery", Relation: choice.Relation, Latitude: &lat, Longitude: &lon, PolicyVersion: choice.PolicyVersion, TermsVersion: choice.TermsVersion, AcceptedTerms: true}
		result, err := registrar.Register(ctx, "synthetic-test", input)
		if err != nil || result.Store.Published || result.Store.Relation != choice.Relation {
			t.Fatalf("register %s: %+v %v", choice.Relation, result, err)
		}
		replay, err := registrar.Register(ctx, "synthetic-test", input)
		if err != nil || !replay.Replay || replay.Store.ID != result.Store.ID {
			t.Fatalf("replay: %+v %v", replay, err)
		}
	}
	owned, err := grants.ListOwnedMerchantStores(ctx, "merchant-seed-proof")
	if err != nil || len(owned) != 2 {
		t.Fatalf("durable owned stores: %+v %v", owned, err)
	}
	other, err := grants.ListOwnedMerchantStores(ctx, "other-merchant")
	if err != nil || len(other) != 0 {
		t.Fatalf("cross-actor rows: %+v %v", other, err)
	}
	policy, err := policySource.ReadRegistrationPolicy(ctx, "sanaa", "DIRECT")
	if err != nil {
		t.Fatal(err)
	}
	_, err = policySource.ApplyRegistrationPolicy(ctx, "operator-seed-proof", policies.StoreRegistrationPolicyChange{CityID: "sanaa", Relation: "DIRECT", OperationID: "disable-direct-proof", ExpectedVersion: 1, Enabled: false, TermsVersion: policy.TermsVersion, TermsText: policy.TermsText, Reason: "test disables registration"})
	if err != nil {
		t.Fatal(err)
	}
	if err := BootstrapFresh(ctx, db, schema, dir); err == nil || !strings.Contains(err.Error(), "refuses an existing schema") {
		t.Fatalf("unsafe reapply: %v", err)
	}
	policy, err = policySource.ReadRegistrationPolicy(ctx, "sanaa", "DIRECT")
	if err != nil || policy.Enabled || policy.Version != 2 {
		t.Fatalf("operator decision overwritten: %+v %v", policy, err)
	}
	options, err = registrar.Options(ctx, "synthetic-test")
	if err != nil || len(options.Choices) != 1 || options.Choices[0].Relation != "MARKETPLACE" {
		t.Fatalf("disabled relation leaked: %+v %v", options, err)
	}
}

type seedTestIdentity struct{}

func (seedTestIdentity) ResolveCurrentSession(_ context.Context, token string) (identityaccess.VerifiedActor, error) {
	if token != "synthetic-test" {
		return identityaccess.VerifiedActor{}, errors.New("unauthorized test token")
	}
	return identityaccess.VerifiedActor{Subject: "merchant-seed-proof", Role: identityaccess.MerchantRole}, nil
}
func (seedTestIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	return identityaccess.ErrForbidden
}

func TestRegressionFixtureDatabaseAdmission(t *testing.T) {
	for _, tc := range []struct {
		database, role string
		want           bool
	}{
		{"bthwani_dsh_regression_test", "bthwani_dsh_regression_owner", true},
		{"bthwani_dsh_regression_test", "bthwani_ci", false},
		{"bthwani_refoundation", "bthwani_ci", false},
		{"bthwani_dsh_regression_test", "bthwani_wlt_dsh_fixture", false},
		{"bthwani_dsh_dev", "bthwani_dsh_owner", false},
		{"bthwani_dsh_boundary_fixture", "bthwani_dsh_regression_owner", false},
		{"bthwani_identity_dev", "bthwani_dsh_regression_owner", false},
		{"bthwani_wlt_dev", "bthwani_dsh_regression_owner", false},
		{"postgres", "bthwani_dsh_regression_owner", false},
		{"", "", false},
	} {
		if got := regressionFixturePrincipal(tc.database, tc.role); got != tc.want {
			t.Errorf("regression admission %q/%q: got %t want %t", tc.database, tc.role, got, tc.want)
		}
	}
}
