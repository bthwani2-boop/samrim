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

// BeginTransaction owns native transaction admission for DSH repositories
// that do not need an earlier domain-specific transaction precondition.
// A failed namespace binding never returns an admitted transaction.
func BeginTransaction(ctx context.Context, db *sql.DB, schema string, options *sql.TxOptions) (*sql.Tx, error) {
	if db == nil || !Valid(schema) {
		return nil, errors.New("invalid DSH transaction configuration")
	}
	tx, err := db.BeginTx(ctx, options)
	if err != nil {
		return nil, err
	}
	if err = BindTransaction(ctx, tx, schema); err != nil {
		_ = tx.Rollback()
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errors.New("DSH owner namespace unavailable")
		}
		return nil, err
	}
	return tx, nil
}

// TextCommand invokes a static, parameterized DSH SQL command in its admitted
// namespace. The domain owns the statement, validation and outcome; this
// transaction boundary returns a result only after commit.
func TextCommand(ctx context.Context, db *sql.DB, schema, statement string, args ...any) (string, error) {
	tx, err := BeginTransaction(ctx, db, schema, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var outcome string
	if err := tx.QueryRowContext(ctx, statement, args...).Scan(&outcome); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return outcome, nil
}
