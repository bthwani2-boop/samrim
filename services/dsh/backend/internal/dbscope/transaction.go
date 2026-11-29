// Package dbscope admits DSH owner transactions and dedicated development principals.
// It does not own business facts or grant database privileges.
package dbscope

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
)

const (
	DevelopmentDatabase    = "bthwani_dsh_dev"
	DevelopmentRuntimeRole = "bthwani_dsh_runtime"
	fixtureDatabaseName    = "bthwani_refoundation"
)

var identifier = regexp.MustCompile("^[a-z][a-z0-9_]{0,62}$")

func isDevelopmentSchema(schema string) bool {
	return identifier.MatchString(schema) && strings.HasPrefix(schema, "dsh_test_") && len(schema) > len("dsh_test_")
}

func validateScope(schema string, relations []string) error {
	if (schema != "dsh" && !isDevelopmentSchema(schema)) || len(relations) == 0 {
		return errors.New("invalid DSH owner transaction scope")
	}
	for _, relation := range relations {
		if !identifier.MatchString(relation) {
			return errors.New("invalid DSH owner relation identifier")
		}
	}
	return nil
}

// Bind installs a transaction-local search path and proves each required
// relation resolves to the DSH owner object, never a catalog or temp fallback.
// The caller owns rollback if it supplied the transaction.
func Bind(ctx context.Context, tx *sql.Tx, schema string, requiredRelations ...string) error {
	if tx == nil {
		return errors.New("invalid DSH owner transaction scope")
	}
	if err := validateScope(schema, requiredRelations); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx,
		"SELECT pg_catalog.set_config('search_path', 'pg_catalog,' || pg_catalog.quote_ident($1) || ',pg_temp', true)", schema); err != nil {
		return err
	}
	for _, relation := range requiredRelations {
		var exact bool
		err := tx.QueryRowContext(ctx, "SELECT COALESCE(pg_catalog.to_regclass($1) = pg_catalog.to_regclass(pg_catalog.format('%I.%I',$2::text,$1::text)), false)",
			relation, schema).Scan(&exact)
		if err != nil {
			return err
		}
		if !exact {
			return errors.New("required DSH owner relation unavailable")
		}
	}
	return nil
}

// Begin refuses invalid ownership before allocating a transaction and never
// returns a transaction whose binding failed.
func Begin(ctx context.Context, db *sql.DB, schema string, options *sql.TxOptions, requiredRelations ...string) (*sql.Tx, error) {
	if db == nil {
		return nil, errors.New("invalid DSH owner transaction scope")
	}
	if err := validateScope(schema, requiredRelations); err != nil {
		return nil, err
	}
	tx, err := db.BeginTx(ctx, options)
	if err != nil {
		return nil, err
	}
	if err := Bind(ctx, tx, schema, requiredRelations...); err != nil {
		return nil, errors.Join(err, tx.Rollback())
	}
	return tx, nil
}

// IsDevelopmentDatabase admits the dedicated owner and the historical,
// explicitly isolated CI fixture. No arbitrary database aliases are allowed.
func IsDevelopmentDatabase(name string) bool {
	return name == DevelopmentDatabase || name == fixtureDatabaseName
}

// IsCartPrincipal binds each admitted development database to its exact role.
func IsCartPrincipal(database, role string) bool {
	switch database {
	case DevelopmentDatabase:
		return role == DevelopmentRuntimeRole
	case fixtureDatabaseName:
		return role == "bthwani_ci" || role == "bthwani_agent02"
	default:
		return false
	}
}

// VerifyDevelopmentRuntime admits only the dedicated, non-owning serving
// principal. Object ownership confers DDL authority even without CREATE or
// ordinary ACL grants. PostgreSQL records ownership cluster-wide in pg_shdepend;
// namespace CREATE must also be absent across the connected database.
func VerifyDevelopmentRuntime(ctx context.Context, db *sql.DB, schema string) error {
	if db == nil || !isDevelopmentSchema(schema) {
		return errors.New("DSH development database scope invalid")
	}
	var admitted bool
	err := db.QueryRowContext(ctx, `SELECT current_database()=$1
		AND session_user=current_user AND current_user=$2 AND r.rolcanlogin
		AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)
		AND NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_shdepend d
			WHERE d.refclassid=pg_catalog.to_regclass('pg_catalog.pg_authid')
				AND d.refobjid=r.oid AND d.deptype='o'
		)
		AND NOT pg_catalog.has_database_privilege(current_database(),'CREATE,TEMP')
		AND NOT EXISTS (
			SELECT 1 FROM pg_catalog.pg_namespace n
			WHERE pg_catalog.has_schema_privilege(n.oid,'CREATE')
		)
		AND EXISTS (
			SELECT 1 FROM pg_catalog.pg_namespace n
			WHERE n.nspname=$3 AND pg_catalog.has_schema_privilege(n.oid,'USAGE')
		)
		FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`, DevelopmentDatabase, DevelopmentRuntimeRole, schema).Scan(&admitted)
	if err != nil || !admitted {
		return errors.New("DSH development runtime requires its dedicated database and limited role")
	}
	return nil
}
