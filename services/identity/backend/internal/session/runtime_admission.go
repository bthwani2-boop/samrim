package session

import (
	"context"
	"database/sql"
	"errors"
)

// DevelopmentDatabase and DevelopmentRuntimeRole are the dedicated, restricted
// owner database and serving principal. Historical fixtures remain available
// only to local integration tests, not serving containers.
const DevelopmentDatabase = "bthwani_identity_dev"
const DevelopmentRuntimeRole = "bthwani_identity_runtime"

// VerifyDevelopmentRuntime admits only the dedicated non-owning principal.
// Effective database ACLs must isolate both directions between business owners.
func VerifyDevelopmentRuntime(ctx context.Context, db *sql.DB, schema string) error {
	if db == nil || !IsIsolatedTestSchema(schema) {
		return errors.New("Identity development database scope invalid")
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
			WHERE d.datname IN ('bthwani_dsh_dev','bthwani_wlt_dev')
				AND pg_catalog.has_database_privilege(d.oid,'CONNECT')
		)
		AND NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_roles peer
			WHERE peer.rolname IN ('bthwani_dsh_runtime','bthwani_wlt_runtime')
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
		return errors.New("Identity development runtime requires its dedicated database and limited role")
	}
	return VerifyIsolatedBaseline(ctx, db, schema)
}

// VerifyIsolatedBaseline is the common readiness check for a freshly installed
// synthetic schema and the connected Identity principal. Catalog facts prove
// required tables, primary keys, access and enabled owner triggers without
// reading credentials, mutating data or applying SQL.
func VerifyIsolatedBaseline(ctx context.Context, db *sql.DB, schema string) error {
	if db == nil || !IsIsolatedTestSchema(schema) || ctx.Err() != nil {
		return errors.New("Identity isolated baseline unavailable")
	}
	var admitted bool
	err := db.QueryRowContext(ctx, identityReadinessSQL, schema).Scan(&admitted)
	if err != nil || !admitted || ctx.Err() != nil {
		return errors.New("Identity isolated baseline unavailable")
	}
	return nil
}

const identityReadinessSQL = `WITH required(name, reads, inserts, updates, locks) AS (
 VALUES
 ('actors',true,true,false,true),
 ('actor_roles',true,true,true,true),
 ('customer_phone_challenges',true,true,true,true),
 ('auth_sessions',true,true,true,true),
 ('auth_session_families',true,true,true,true),
 ('auth_refresh_tokens',true,true,true,true),
 ('operator_permissions',true,true,true,true),
 ('operator_bootstrap',true,true,false,true),
 ('operator_permission_commands',true,true,false,true),
 ('operator_passkey_users',true,true,false,true),
 ('operator_passkey_credentials',true,true,true,true),
 ('operator_passkey_ceremonies',true,true,true,true),
 ('operator_passkey_recovery_proofs',true,false,true,true),
 ('operator_passkey_audit',false,true,false,false),
 ('operator_initial_bootstrap',true,true,true,true)
), required_triggers(relation, name, routine, event_type) AS (
 VALUES
 ('auth_sessions','auth_sessions_revoke_persistent_family','revoke_persistent_family_on_access',17),
 ('operator_bootstrap','original_operator_marker_immutable','deny_operator_admin_audit_mutation',27),
 ('operator_permission_commands','operator_permission_command_immutable','deny_operator_admin_audit_mutation',27),
 ('operator_passkey_audit','operator_passkey_audit_immutable','deny_operator_admin_audit_mutation',27)
)
SELECT EXISTS (
 SELECT 1 FROM pg_catalog.pg_namespace n
 WHERE n.nspname=$1 AND pg_catalog.has_schema_privilege(n.oid,'USAGE')
 AND NOT EXISTS (
  SELECT 1 FROM required r
  WHERE NOT EXISTS (
   SELECT 1 FROM pg_catalog.pg_class c
   WHERE c.relnamespace=n.oid AND c.relname=r.name AND c.relkind='r'
   AND c.relowner=n.nspowner
   AND EXISTS (SELECT 1 FROM pg_catalog.pg_index i
      WHERE i.indrelid=c.oid AND i.indisprimary AND i.indisvalid AND i.indisready)
   AND (NOT r.reads OR pg_catalog.has_table_privilege(c.oid,'SELECT'))
   AND (NOT r.inserts OR pg_catalog.has_table_privilege(c.oid,'INSERT'))
   AND (NOT r.updates OR pg_catalog.has_table_privilege(c.oid,'UPDATE'))
   AND (NOT r.locks OR pg_catalog.has_any_column_privilege(c.oid,'UPDATE'))
  )
 )
 AND EXISTS (
  SELECT 1 FROM pg_catalog.pg_constraint k
  JOIN pg_catalog.pg_class c ON c.oid=k.conrelid
  JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname='id' AND NOT a.attisdropped
  WHERE c.relnamespace=n.oid AND c.relname='actors' AND c.relkind='r'
    AND k.conname='actors_id_domain' AND k.contype='c'
    AND k.conenforced AND k.convalidated AND k.conkey=ARRAY[a.attnum]
 )
 AND NOT EXISTS (
  SELECT 1 FROM required_triggers r
  WHERE NOT EXISTS (
   SELECT 1 FROM pg_catalog.pg_trigger t
   JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
   JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid
   WHERE c.relnamespace=n.oid AND c.relname=r.relation AND t.tgname=r.name
   AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=r.event_type
   AND p.pronamespace=n.oid AND p.proname=r.routine AND p.proowner=n.nspowner
  )
 )
)`
