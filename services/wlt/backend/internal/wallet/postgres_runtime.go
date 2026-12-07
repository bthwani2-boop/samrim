package wallet

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// Singleton owner facts and table-valued command receipts must not select
// an arbitrary first row. The caller bounds the query to two rows; the
// second row is evidence of an invalid owner result, never a fallback.
func scanUniqueOwnerRow(ctx context.Context, tx *sql.Tx, query string, args []any, dest ...any) error {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return err
		}
		return sql.ErrNoRows
	}
	if err := rows.Scan(dest...); err != nil {
		return err
	}
	if rows.Next() {
		return errors.New("ambiguous WLT owner result")
	}
	return rows.Err()
}

// Financial writes may commit only within the narrowest observed authority
// lifetime. The transaction itself is bound to the first observation; a
// later, shorter observation also bounds the final owner-catalog check.
// This is admission before dispatch, not atomic cross-owner revocation.
// Once COMMIT is dispatched, an uncertain result requires owner readback.
func commitFinancialTransaction(ctx context.Context, actor principal, verify func(context.Context) error, commit func() error) error {
	bounded, cancel := context.WithDeadline(ctx, actor.Expires)
	defer cancel()
	deadline, _ := bounded.Deadline()
	current := func() error {
		if err := bounded.Err(); err != nil {
			return err
		}
		if !time.Now().Before(deadline) {
			return context.DeadlineExceeded
		}
		return nil
	}
	if err := current(); err != nil {
		return err
	}
	if err := verify(bounded); err != nil {
		return err
	}
	if err := current(); err != nil {
		return err
	}
	return commit()
}

// The projection and its catalog admission use one actual PostgreSQL
// connection. READ COMMITTED provides fresh observations around the bounded
// projection read, including after a lock wait. No financial read can publish
// a result from a rejected transaction. Identity and DSH are still checked
// independently by the existing HTTP authority boundary.
func readAdmittedRuntime[T any](ctx context.Context, db *sql.DB, read func(*sql.Tx) (T, error)) (T, error) {
	var empty T
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted, ReadOnly: true})
	if err != nil {
		return empty, err
	}
	defer tx.Rollback()
	if err := verifyDatabaseAdmission(ctx, tx, RuntimeAdmissionSQL); err != nil {
		return empty, err
	}
	result, err := read(tx)
	if err != nil {
		return empty, err
	}
	if err := verifyDatabaseAdmission(ctx, tx, RuntimeAdmissionSQL); err != nil {
		return empty, err
	}
	if err := tx.Commit(); err != nil {
		return empty, err
	}
	return result, nil
}
