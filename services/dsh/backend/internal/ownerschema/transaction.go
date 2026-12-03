package ownerschema

import (
	"context"
	"database/sql"
	"errors"
)

// BindTransaction selects the admitted DSH namespace for constant statements.
// It never mutates a pooled session. Refuse a connection with a temporary
// namespace: PostgreSQL could otherwise resolve a missing owner relation there.
func BindTransaction(ctx context.Context, tx *sql.Tx, schema string) error {
	if !Valid(schema) {
		return errors.New("invalid DSH owner namespace")
	}
	var path string
	return tx.QueryRowContext(ctx, "SELECT pg_catalog.set_config('search_path', 'pg_catalog,' || pg_catalog.quote_ident(n.nspname) || ',pg_temp', true) FROM pg_catalog.pg_namespace n WHERE n.nspname=$1 AND pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.pg_my_temp_schema()=0", schema).Scan(&path)
}
