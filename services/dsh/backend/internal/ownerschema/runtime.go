package ownerschema

import (
	"context"
	"database/sql"
	"errors"
)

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
	if db == nil || !Isolated(schema) {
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

// IsolatedCheckoutPrincipal admits only the exact database/principal pairs
// used by the current development runtime and the two native checkout and
// orderability test stages. A role from one stage has no authority in another.
func IsolatedCheckoutPrincipal(database, role string, sameLoginRole bool) bool {
	return sameLoginRole && ((database == DevelopmentDatabase && role == DevelopmentRuntimeRole) ||
		(database == RegressionDatabase && role == RegressionOwnerRole) ||
		(database == OrderabilityDatabase && role == OrderabilityOwnerRole))
}

// VerifyCheckoutTransaction admits the actual connected principal for a
// Customer or fulfillment transaction, not a role assumed with SET ROLE.
// Keep database and session-role admission together at the schema owner.
// Transaction isolation and business authority remain with the caller.
func VerifyCheckoutTransaction(ctx context.Context, tx *sql.Tx) error {
	if tx == nil {
		return errors.New("DSH checkout requires an isolated owner transaction")
	}
	var database, role string
	var sameLoginRole bool
	if err := tx.QueryRowContext(ctx, "SELECT pg_catalog.current_database(),current_user,session_user=current_user").
		Scan(&database, &role, &sameLoginRole); err != nil || !IsolatedCheckoutPrincipal(database, role, sameLoginRole) {
		return errors.New("DSH checkout requires its exact isolated database and login role")
	}
	return nil
}
