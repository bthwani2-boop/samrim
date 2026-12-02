package storeavailability

import (
	"context"
	"database/sql"
	"errors"
	"os"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/lib/pq"
)

// SeedFreshSyntheticRegistration initializes empty synthetic registration
// registries inside an explicit owner transaction. No serving route invokes it.
func SeedFreshSyntheticRegistration(ctx context.Context, tx *sql.Tx, schema string) error {
	if tx == nil || os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		os.Getenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION") != "true" ||
		!ownerschema.Isolated(schema) {
		return errors.New("synthetic registration bootstrap scope denied")
	}
	var database, role string
	var sameSession bool
	if err := tx.QueryRowContext(ctx, "SELECT current_database(),current_user,session_user=current_user").Scan(&database, &role, &sameSession); err != nil || !sameSession ||
		!((database == DevelopmentDatabase && (role == DevelopmentOwnerRole || role == DevelopmentRuntimeRole)) ||
			(database == RegressionDatabase && role == RegressionOwnerRole)) {
		return errors.New("synthetic registration bootstrap database denied")
	}
	var empty bool
	if err := tx.QueryRowContext(ctx, `SELECT NOT (
		EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.service_cities) OR EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.verticals) OR
		EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.stores) OR EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.store_registration_terms) OR
		EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.store_registration_policies) OR EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.store_registration_policy_commands) OR
		EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.store_registration_commands))`).Scan(&empty); err != nil || !empty {
		return errors.New("synthetic registration bootstrap requires empty owner registries")
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO "+pq.QuoteIdentifier(schema)+".service_cities(id,active,timezone_name) VALUES('sanaa',true,'Asia/Aden')"); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "INSERT INTO "+pq.QuoteIdentifier(schema)+".verticals(id,active) VALUES('grocery',true)"); err != nil {
		return err
	}
	for _, relation := range []string{"MARKETPLACE", "DIRECT"} {
		_, err := applyRegistrationPolicyTx(ctx, tx, schema, syntheticRegistrationActor, syntheticRegistrationChange(relation))
		if err != nil {
			return err
		}
	}
	return nil
}

const syntheticRegistrationActor = "system:dev-registration-bootstrap"

func syntheticRegistrationChange(relation string) StoreRegistrationPolicyChange {
	return StoreRegistrationPolicyChange{
		CityID: "sanaa", Relation: relation, OperationID: "dev-registration-v1-" + relation,
		ExpectedVersion: 0, Enabled: true, TermsVersion: "dev-merchant-terms-v1",
		TermsText: "هذه الشروط مخصصة لاختبار تسجيل المتاجر في بيئة تطوير بثواني فقط، ولا تنشئ التزامات تجارية أو مالية فعلية. يخضع المتجر لمراجعة بياناته واعتماده قبل النشر واستقبال الطلبات.",
		Reason:    "تهيئة تسجيل المتاجر التجريبية في صنعاء بناءً على اعتماد مالك المشروع، دون تفعيل الإنتاج.",
	}
}

// SeedDevelopmentRegistration fills absent synthetic registration policies
// on an admitted development database. The live project can also explicitly
// initialize empty reference registries.
func SeedDevelopmentRegistration(ctx context.Context, db *sql.DB, schema string) error {
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" {
		return errors.New("development registration seed requires isolated mode")
	}
	if err := VerifyDevelopmentRuntime(ctx, db, schema); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var admitted bool
	if err = tx.QueryRowContext(ctx, "SELECT current_database()=$1 AND current_user=$2 AND session_user=$2",
		DevelopmentDatabase, DevelopmentRuntimeRole).Scan(&admitted); err != nil || !admitted {
		return errors.New("development registration seed principal denied")
	}
	// Use the same per-policy transaction lock as ordinary operator commands.
	// Both seed runs take these locks in the same order before reading state.
	relations := []string{"MARKETPLACE", "DIRECT"}
	for _, relation := range relations {
		if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84926,hashtext($1))", "sanaa:"+relation); err != nil {
			return err
		}
	}
	if os.Getenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION") == "true" {
		if os.Getenv("BTHWANI_ISOLATED_CONTAINER_MODE") != "true" ||
			os.Getenv("DSH_LOCAL_DEVELOPMENT_PROJECT") != "bthwani-live" || schema != "dsh_test_dev" {
			return errors.New("synthetic reference initialization requires the isolated live owner")
		}
		var revision int64
		if err = tx.QueryRowContext(ctx, "SELECT revision FROM "+pq.QuoteIdentifier(schema)+".public_revision WHERE singleton FOR UPDATE").Scan(&revision); err != nil {
			return err
		}
		if revision != 0 {
			return errors.New("synthetic reference initialization requires an unused public registry")
		}
		if err = SeedFreshSyntheticRegistration(ctx, tx, schema); err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, "SELECT "+pq.QuoteIdentifier(schema)+".advance_public_revision()"); err != nil {
			return err
		}
		return tx.Commit()
	}
	var activeCity, activeVertical bool
	if err = tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(schema)+".service_cities WHERE id='sanaa' FOR SHARE").Scan(&activeCity); err != nil || !activeCity {
		return errors.New("development registration requires active Sanaa reference data")
	}
	if err = tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(schema)+".verticals WHERE id='grocery' FOR SHARE").Scan(&activeVertical); err != nil || !activeVertical {
		return errors.New("development registration requires active grocery reference data")
	}
	for _, relation := range relations {
		var exists, history bool
		if err = tx.QueryRowContext(ctx, `SELECT
			EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.store_registration_policies WHERE city_id='sanaa' AND relation=$1),
			EXISTS(SELECT 1 FROM `+pq.QuoteIdentifier(schema)+`.store_registration_policy_commands WHERE city_id='sanaa' AND relation=$1)`,
			relation).Scan(&exists, &history); err != nil {
			return err
		}
		if exists {
			continue
		}
		if history {
			return errors.New("missing registration policy has retained command history")
		}
		if _, err = applyRegistrationPolicyTx(ctx, tx, schema, syntheticRegistrationActor, syntheticRegistrationChange(relation)); err != nil {
			return err
		}
	}
	return tx.Commit()
}

const (
	DevelopmentDatabase    = "bthwani_dsh_dev"
	DevelopmentOwnerRole   = "bthwani_dsh_owner"
	DevelopmentRuntimeRole = "bthwani_dsh_runtime"
	RegressionDatabase     = "bthwani_dsh_regression_test"
	RegressionOwnerRole    = "bthwani_dsh_regression_owner"
)

// VerifyDevelopmentRuntime admits only the dedicated non-owning principal.
// Effective database ACLs must isolate both directions between business owners.
func VerifyDevelopmentRuntime(ctx context.Context, db *sql.DB, schema string) error {
	if db == nil || !ownerschema.Isolated(schema) {
		return errors.New("DSH development database scope invalid")
	}
	var admitted bool
	err := db.QueryRowContext(ctx, `SELECT current_database()=$1
		AND session_user=current_user AND current_user=$2 AND r.rolcanlogin
		AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls OR r.rolinherit)
		AND NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_auth_members m
			WHERE m.member=r.oid OR m.roleid=r.oid
		)
		AND NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_shdepend d
			WHERE d.refclassid=pg_catalog.to_regclass('pg_catalog.pg_authid')
				AND d.refobjid=r.oid AND d.deptype='o'
		)
		AND pg_catalog.has_database_privilege(current_database(),'CONNECT')
		AND NOT pg_catalog.has_database_privilege(current_database(),'CREATE,TEMP,CONNECT WITH GRANT OPTION')
		AND NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_database d
			WHERE d.datname IN ('bthwani_identity_dev','bthwani_wlt_dev')
				AND pg_catalog.has_database_privilege(d.oid,'CONNECT')
		)
		AND NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_roles peer
			WHERE peer.rolname IN ('bthwani_identity_runtime','bthwani_wlt_runtime')
				AND pg_catalog.has_database_privilege(peer.oid,current_database(),'CONNECT')
		)
		AND NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_namespace n
			WHERE pg_catalog.has_schema_privilege(n.oid,'CREATE')
		)
		AND EXISTS (
			SELECT 1 FROM pg_catalog.pg_namespace n
			WHERE n.nspname=$3 AND n.nspowner<>r.oid
				AND pg_catalog.has_schema_privilege(n.oid,'USAGE')
		)
		FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`, DevelopmentDatabase, DevelopmentRuntimeRole, schema).Scan(&admitted)
	if err != nil || !admitted {
		return errors.New("DSH development runtime requires its dedicated database and limited role")
	}
	return nil
}
