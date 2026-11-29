-- Apply transactionally as the database owner after the fresh Identity baseline.
-- This does not create roles, activate a login or install credentials.
DO $scope$
BEGIN
    IF current_database() <> 'bthwani_identity_dev'
        OR current_user <> 'bthwani_identity_owner'
        OR '__SCHEMA__' !~ '^identity_test_[a-z0-9_]{1,49}$'
        OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database
            WHERE datname = current_database() AND datdba = current_user::regrole)
        OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace
            WHERE nspname = '__SCHEMA__' AND nspowner = current_user::regrole)
        OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
            WHERE r.rolname = 'bthwani_identity_runtime'
                AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
                    OR r.rolreplication OR r.rolbypassrls OR r.rolinherit)
                AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid)
                AND pg_catalog.has_database_privilege(r.oid, current_database(), 'CONNECT')
                AND NOT pg_catalog.has_database_privilege(r.oid, current_database(), 'CREATE,TEMP,CONNECT WITH GRANT OPTION')
                AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
                    WHERE pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')))
    THEN
        RAISE EXCEPTION 'Identity runtime access requires a fresh dedicated owner and restricted principal';
    END IF;
END;
$scope$;

REVOKE ALL ON SCHEMA __SCHEMA__ FROM PUBLIC;
GRANT USAGE ON SCHEMA __SCHEMA__ TO bthwani_identity_runtime;
REVOKE EXECUTE ON FUNCTION __SCHEMA__.deny_operator_admin_audit_mutation(),
    __SCHEMA__.revoke_persistent_family_on_access() FROM PUBLIC;
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON
    __SCHEMA__.actor_roles, __SCHEMA__.customer_phone_challenges,
    __SCHEMA__.auth_sessions, __SCHEMA__.auth_session_families, __SCHEMA__.auth_refresh_tokens,
    __SCHEMA__.operator_permissions, __SCHEMA__.operator_passkey_credentials,
    __SCHEMA__.operator_passkey_ceremonies, __SCHEMA__.operator_initial_bootstrap
TO bthwani_identity_runtime;
GRANT SELECT, INSERT ON
    __SCHEMA__.actors, __SCHEMA__.operator_bootstrap,
    __SCHEMA__.operator_permission_commands, __SCHEMA__.operator_passkey_users
TO bthwani_identity_runtime;
GRANT SELECT, UPDATE ON __SCHEMA__.operator_passkey_recovery_proofs TO bthwani_identity_runtime;
GRANT INSERT ON __SCHEMA__.operator_passkey_audit TO bthwani_identity_runtime;

-- Row locks require UPDATE on a column. The marker and command triggers
-- still reject every actual mutation of those rows.
GRANT UPDATE (updated_at) ON __SCHEMA__.actors TO bthwani_identity_runtime;
GRANT UPDATE (recorded_at) ON __SCHEMA__.operator_bootstrap, __SCHEMA__.operator_permission_commands
TO bthwani_identity_runtime;
GRANT UPDATE (created_at) ON __SCHEMA__.operator_passkey_users TO bthwani_identity_runtime;
