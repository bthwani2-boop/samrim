package session

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
)

var schemaRule = regexp.MustCompile(`^[a-z][a-z0-9_]{0,62}$`)

type PostgresReader struct {
	db     *sql.DB
	schema string
}

// IsIsolatedTestSchema is the single canonical validation shared by the
// development listener and the PostgreSQL owner. No protected namespace is valid.
func IsIsolatedTestSchema(schema string) bool {
	return schemaRule.MatchString(schema) && strings.HasPrefix(schema, "identity_test_") &&
		len(schema) > len("identity_test_")
}

func NewPostgresReader(db *sql.DB, schema string) (*PostgresReader, error) {
	if db == nil || !IsIsolatedTestSchema(schema) {
		return nil, errors.New("invalid Identity owner data source")
	}
	return &PostgresReader{db: db, schema: schema}, nil
}

// Read-only Repeatable Read owns session and effective permission decisions;
// credential revocation uses an atomic conditional write without an older
// read snapshot, so concurrent logout retries cannot succeed twice.
func (r *PostgresReader) beginRead(ctx context.Context) (*sql.Tx, error) {
	return r.begin(ctx, true)
}

func (r *PostgresReader) begin(ctx context.Context, readOnly bool) (*sql.Tx, error) {
	if r == nil || r.db == nil {
		return nil, errors.New("identity database not connected")
	}
	isolation := sql.LevelRepeatableRead
	if !readOnly {
		// SQL UPDATE is the single atomic authorization/write boundary.
		// ReadCommitted permits concurrent losers to observe the committed
		// revoked_at value instead of emitting a serialization error.
		isolation = sql.LevelReadCommitted
	}
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: readOnly, Isolation: isolation})
	if err != nil {
		return nil, err
	}
	// Quote the strictly validated owner schema using a bound parameter.
	// The transaction-local path cannot escape into pooled connections.
	_, err = tx.ExecContext(ctx,
		"SELECT pg_catalog.set_config('search_path', 'pg_catalog,' || pg_catalog.quote_ident($1) || ',pg_temp', true)",
		r.schema)
	if err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

// invalidateOperatorSessionsTx owns a security epoch transition for a locked,
// active Operator role. It must run inside the credential or permission
// transaction. A bigint epoch is an equality fence, not a public revision;
// its terminal value can be reused only after retiring every old credential.
// Explicit family retirement also covers stale/orphaned families whose
// current access row was already revoked or is missing.
func invalidateOperatorSessionsTx(ctx context.Context, tx *sql.Tx, actorID string) error {
	changed, err := tx.ExecContext(ctx, "UPDATE actor_roles SET version=CASE WHEN version=9223372036854775807 THEN 1 ELSE version+1 END,updated_at=clock_timestamp() WHERE actor_id=$1 AND role='operator' AND status='ACTIVE'", actorID)
	if err != nil {
		return err
	}
	count, err := changed.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return ErrUnauthorized
	}
	return retireRoleSessionsTx(ctx, tx, actorID, "operator")
}

// Every transaction that can issue a session or rotate a family locks its
// actor before observing or locking credentials. Role re-entry, permission
// changes and credential ceremonies already serialize on that same actor.
// NO KEY UPDATE protects standing without conflicting with FK key-share.
func lockAccessActorTx(ctx context.Context, tx *sql.Tx, digest [32]byte) error {
	var actor string
	err := tx.QueryRowContext(ctx, "SELECT a.id FROM auth_sessions s JOIN actors a ON a.id=s.actor_id WHERE s.token_digest=$1 FOR NO KEY UPDATE OF a", digest[:]).Scan(&actor)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthorized
	}
	return err
}

func lockRefreshActorTx(ctx context.Context, tx *sql.Tx, digest [32]byte) error {
	var actor string
	err := tx.QueryRowContext(ctx, "SELECT a.id FROM auth_refresh_tokens t JOIN auth_session_families f ON f.id=t.family_id JOIN actors a ON a.id=f.actor_id WHERE t.token_digest=$1 FOR NO KEY UPDATE OF a", digest[:]).Scan(&actor)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthorized
	}
	return err
}

// Retirement is permanent even if the database clock moved backwards.
// The non-null marker rejects a not-yet-issued access, and GREATEST retains
// the baseline's chronological constraint. The trigger retires its family.
func retireAccessTx(ctx context.Context, tx *sql.Tx, digest []byte) error {
	_, err := tx.ExecContext(ctx, "UPDATE auth_sessions SET revoked_at=GREATEST(issued_at,clock_timestamp()) WHERE token_digest=$1 AND revoked_at IS NULL", digest)
	return err
}

// The caller holds the actor lock. Retire every prior access and family for
// precisely the affected role before issuing a replacement or changing rights.
// Explicit family retirement covers any existing orphaned/stale family.
func retireRoleSessionsTx(ctx context.Context, tx *sql.Tx, actor, role string) error {
	_, err := tx.ExecContext(ctx, "UPDATE auth_sessions SET revoked_at=GREATEST(issued_at,clock_timestamp()) WHERE actor_id=$1 AND role=$2 AND revoked_at IS NULL", actor, role)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, "UPDATE auth_session_families SET revoked_at=clock_timestamp() WHERE actor_id=$1 AND role=$2 AND revoked_at IS NULL", actor, role)
	return err
}

// Revoke is the sole Identity owner write for this bounded logout endpoint.
// One conditional SQL update guarantees that a suspended/stale/revoked bearer
// cannot act, and it cannot revoke another actor's credential.
func (r *PostgresReader) Revoke(ctx context.Context, digest [32]byte) error {
	return r.revokeExpected(ctx, digest, nil, "")
}

func (r *PostgresReader) revokeExpected(ctx context.Context, digest [32]byte, expected *SessionContext, expectedFamily string) error {
	if expected != nil && !validSessionContext(expected.ActorID, expected.Role) {
		return ErrPersistentContextChanged
	}
	tx, err := r.begin(ctx, false)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Lock the presented session before checking expiry. A concurrent writer
	// may hold this row past the credential deadline: CURRENT_TIMESTAMP
	// would still represent this transaction's earlier start time.
	var lockedActor, lockedRole string
	err = tx.QueryRowContext(ctx,
		"SELECT actor_id,role FROM auth_sessions WHERE token_digest=$1 FOR UPDATE", digest[:],
	).Scan(&lockedActor, &lockedRole)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrUnauthorized
	}
	if err != nil {
		return err
	}
	var expectedActor, expectedRole any
	if expected != nil {
		if lockedActor != expected.ActorID || lockedRole != expected.Role {
			return ErrPersistentContextChanged
		}
		expectedActor, expectedRole = expected.ActorID, expected.Role
	}
	if expectedFamily != "" {
		var familyMatches bool
		err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM auth_session_families
			WHERE current_access_digest=$1 AND id=$2::uuid AND revoked_at IS NULL
			  AND idle_expires_at>clock_timestamp() AND absolute_expires_at>clock_timestamp())`,
			digest[:], expectedFamily).Scan(&familyMatches)
		if err != nil {
			return err
		}
		if !familyMatches {
			return ErrPersistentContextChanged
		}
	}
	result, err := tx.ExecContext(ctx, `UPDATE auth_sessions AS s
        SET revoked_at=GREATEST(s.issued_at,clock_timestamp())
        FROM actors AS a, actor_roles AS ar
        WHERE s.token_digest=$1 AND s.revoked_at IS NULL
          AND ($2::text IS NULL OR (s.actor_id=$2 AND s.role=$3))
          AND s.issued_at<=clock_timestamp() AND s.expires_at>clock_timestamp()
          AND s.actor_id=a.id AND a.status='ACTIVE' AND s.actor_version=a.auth_version
          AND ar.actor_id=s.actor_id AND ar.role=s.role
          AND ar.status='ACTIVE' AND s.role_version=ar.version`, digest[:], expectedActor, expectedRole)
	if err != nil {
		return err
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if affected != 1 {
		return ErrUnauthorized
	}
	return tx.Commit()
}

func lookupPrincipal(ctx context.Context, tx *sql.Tx, digest [32]byte) (Principal, error) {
	const query = `SELECT a.id,s.role,s.expires_at
        FROM auth_sessions s
        JOIN actors a ON a.id=s.actor_id
        JOIN actor_roles ar ON ar.actor_id=s.actor_id AND ar.role=s.role
        WHERE s.token_digest=$1
          AND s.revoked_at IS NULL AND s.issued_at<=CURRENT_TIMESTAMP AND s.expires_at>CURRENT_TIMESTAMP
          AND a.status='ACTIVE' AND ar.status='ACTIVE'
          AND s.actor_version=a.auth_version AND s.role_version=ar.version`
	var principal Principal
	err := tx.QueryRowContext(ctx, query, digest[:]).
		Scan(&principal.ActorID, &principal.Role, &principal.ExpiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Principal{}, ErrUnauthorized
	}
	if err != nil {
		return Principal{}, err
	}
	return principal, nil
}
func (r *PostgresReader) Lookup(ctx context.Context, digest [32]byte) (Principal, error) {
	tx, err := r.beginRead(ctx)
	if err != nil {
		return Principal{}, err
	}
	defer tx.Rollback()
	principal, err := lookupPrincipal(ctx, tx, digest)
	if err != nil {
		return Principal{}, err
	}
	if err = tx.Commit(); err != nil {
		return Principal{}, err
	}
	return principal, nil
}
func (r *PostgresReader) LookupPermission(ctx context.Context, digest [32]byte, permission string) (Principal, error) {
	if !isOperatorPermission(permission) {
		return Principal{}, ErrForbidden
	}
	tx, err := r.beginRead(ctx)
	if err != nil {
		return Principal{}, err
	}
	defer tx.Rollback()
	principal, err := lookupPrincipal(ctx, tx, digest)
	if err != nil {
		return Principal{}, err
	}
	if principal.Role != "operator" {
		return Principal{}, ErrForbidden
	}
	var exists bool
	err = tx.QueryRowContext(ctx,
		"SELECT true FROM operator_permissions WHERE actor_id=$1 AND permission=$2 AND state='ACTIVE'",
		principal.ActorID, permission).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return Principal{}, ErrForbidden
	}
	if err != nil {
		return Principal{}, err
	}
	if !exists {
		return Principal{}, ErrForbidden
	}
	if err = tx.Commit(); err != nil {
		return Principal{}, err
	}
	return principal, nil
}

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
