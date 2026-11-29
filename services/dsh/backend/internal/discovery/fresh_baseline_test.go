package discovery

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeavailability"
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
			owner, err := New(db, tc.schema)
			if tc.schema == "public" || tc.schema == "identity_test_fake" || tc.schema == "dsh_test_" {
				if err == nil || owner != nil {
					t.Fatal("foreign or malformed schema admitted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if err := owner.BootstrapFresh(context.Background(), filepath.Join("database", "schema")); err == nil ||
				!strings.Contains(err.Error(), "requires an isolated owner") {
				t.Fatalf("unsafe fresh bootstrap was not rejected before SQL execution: %v", err)
			}
		})
	}
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	owner, err := New(db, "dsh_test_good")
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"database/migrations", "database/other", "schema", "."} {
		if err := owner.BootstrapFresh(context.Background(), dir); err == nil ||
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
	owner, err := New(db, fmt.Sprintf("dsh_test_failed_%x", time.Now().UnixNano()))
	if err != nil {
		t.Fatal(err)
	}
	source := filepath.Join("..", "..", "..", "database", "schema")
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
	if err := owner.BootstrapFresh(ctx, fixture); err == nil ||
		!strings.Contains(err.Error(), "unreviewed DSH baseline bytes") {
		t.Fatalf("modified source was not rejected before database access: %v", err)
	}
}

func TestOwnerBootstrapFreshRollsBackIncompleteSchema(t *testing.T) {
	owner := newDiscoveryTestOwner(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	files := []freshBaselineSource{
		{name: "first.sql", sql: "CREATE SCHEMA " + owner.Schema},
		{name: "failing.sql", sql: "SELECT missing_column FROM nonexistent_dsh_table"},
	}
	if err := owner.applyFreshBaseline(ctx, files); err == nil || !strings.Contains(err.Error(), "failing.sql") {
		t.Fatalf("expected transaction failure: %v", err)
	}
	var exists bool
	if err := owner.DB.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname=$1)", owner.Schema).Scan(&exists); err != nil || exists {
		t.Fatalf("partial schema persisted: %t %v", exists, err)
	}
	// A failed transaction must not poison a subsequent genuine bootstrap.
	if err := owner.BootstrapFresh(ctx, discoveryBaselineDirectory()); err != nil {
		t.Fatalf("fresh retry after rollback: %v", err)
	}
	var revision int64
	if err := owner.DB.QueryRowContext(ctx, "SELECT revision FROM "+owner.Schema+".public_revision WHERE singleton").Scan(&revision); err != nil || revision != 0 {
		t.Fatalf("recovery revision %d %v", revision, err)
	}
}

func TestOwnerBootstrapFreshInstallsRealDSHAndRefusesReapply(t *testing.T) {
	owner, _ := seededDiscoveryFixture(t)
	ctx := t.Context()
	check := func() {
		t.Helper()
		var count int
		var revision int64
		q := "SELECT (SELECT count(*) FROM " + owner.Schema + ".stores),(SELECT revision FROM " + owner.Schema + ".public_revision WHERE singleton)"
		if err := owner.DB.QueryRowContext(ctx, q).Scan(&count, &revision); err != nil || count != 6 || revision != 1 {
			t.Fatalf("wrong retained data %d/%d %v", count, revision, err)
		}
	}
	check()
	if err := owner.BootstrapFresh(ctx, discoveryBaselineDirectory()); err == nil || !strings.Contains(err.Error(), "refuses an existing schema") {
		t.Fatalf("existing owner accepted: %v", err)
	}
	check()
	t.Run("synthetic-registration-once", verifyFreshSyntheticRegistration)
}

func TestOwnerBackedCaptainStandingFreshBaseline(t *testing.T) {
	owner := newDiscoveryTestOwner(t)
	check := func(want bool) {
		t.Helper()
		for _, table := range []string{"captain_standing", "captain_standing_commands", "captain_standing_audit"} {
			var exists bool
			if err := owner.DB.QueryRowContext(t.Context(), "SELECT pg_catalog.to_regclass($1) IS NOT NULL", owner.Schema+"."+table).Scan(&exists); err != nil || exists != want {
				t.Fatalf("table %s exists=%t want=%t err=%v", table, exists, want, err)
			}
		}
	}
	check(false)
	if err := owner.BootstrapFresh(t.Context(), discoveryBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	check(true)
}

func verifyFreshSyntheticRegistration(t *testing.T) {
	owner := newDiscoveryTestOwner(t)
	db := owner.DB
	t.Setenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION", "true")
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	dir := discoveryBaselineDirectory()
	if err := owner.BootstrapFresh(ctx, dir); err != nil {
		t.Fatal(err)
	}
	var policies, terms, audit, stores int
	check := func() {
		t.Helper()
		q := "SELECT (SELECT count(*) FROM " + owner.Schema + ".store_registration_policies WHERE city_id='sanaa' AND enabled AND version=1 AND terms_version='dev-merchant-terms-v1'),(SELECT count(*) FROM " + owner.Schema + ".store_registration_terms),(SELECT count(*) FROM " + owner.Schema + ".store_registration_policy_commands WHERE actor_id='system:dev-registration-bootstrap'),(SELECT count(*) FROM " + owner.Schema + ".stores)"
		if err := db.QueryRowContext(ctx, q).Scan(&policies, &terms, &audit, &stores); err != nil {
			t.Fatal(err)
		}
		if policies != 2 || terms != 1 || audit != 2 || stores != 0 {
			t.Fatalf("wrong fresh registration data: %d %d %d %d", policies, terms, audit, stores)
		}
	}
	check()
	grants, err := storeavailability.NewPostgresStoreGrants(db, owner.Schema)
	if err != nil {
		t.Fatal(err)
	}
	registrar, err := storeavailability.NewMerchantStoreRegistrar(seedTestIdentity{}, grants)
	if err != nil {
		t.Fatal(err)
	}
	options, err := registrar.Options(ctx, "synthetic-test")
	if err != nil || len(options.Choices) != 2 || len(options.Verticals) != 1 || options.Verticals[0] != "grocery" {
		t.Fatalf("owner options: %+v %v", options, err)
	}
	lat, lon := 15.35, 44.2
	for _, choice := range options.Choices {
		input := storeavailability.MerchantRegistrationRequest{OperationID: "registration-proof-" + choice.Relation, Name: "Synthetic " + choice.Relation, CityID: choice.CityID, VerticalID: "grocery", Relation: choice.Relation, Latitude: &lat, Longitude: &lon, PolicyVersion: choice.PolicyVersion, TermsVersion: choice.TermsVersion, AcceptedTerms: true}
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
	policy, err := registrar.ReadRegistrationPolicy(ctx, "sanaa", "DIRECT")
	if err != nil {
		t.Fatal(err)
	}
	_, err = registrar.ApplyRegistrationPolicy(ctx, "operator-seed-proof", storeavailability.StoreRegistrationPolicyChange{CityID: "sanaa", Relation: "DIRECT", OperationID: "disable-direct-proof", ExpectedVersion: 1, Enabled: false, TermsVersion: policy.TermsVersion, TermsText: policy.TermsText, Reason: "test disables registration"})
	if err != nil {
		t.Fatal(err)
	}
	if err := owner.BootstrapFresh(ctx, dir); err == nil || !strings.Contains(err.Error(), "refuses an existing schema") {
		t.Fatalf("unsafe reapply: %v", err)
	}
	policy, err = registrar.ReadRegistrationPolicy(ctx, "sanaa", "DIRECT")
	if err != nil || policy.Enabled || policy.Version != 2 {
		t.Fatalf("operator decision overwritten: %+v %v", policy, err)
	}
	options, err = registrar.Options(ctx, "synthetic-test")
	if err != nil || len(options.Choices) != 1 || options.Choices[0].Relation != "MARKETPLACE" {
		t.Fatalf("disabled relation leaked: %+v %v", options, err)
	}
}

type seedTestIdentity struct{}

func (seedTestIdentity) ResolveCurrentSession(_ context.Context, token string) (storeavailability.VerifiedActor, error) {
	if token != "synthetic-test" {
		return storeavailability.VerifiedActor{}, errors.New("unauthorized test token")
	}
	return storeavailability.VerifiedActor{Subject: "merchant-seed-proof", Role: storeavailability.MerchantRole}, nil
}
func (seedTestIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	return storeavailability.ErrForbidden
}
