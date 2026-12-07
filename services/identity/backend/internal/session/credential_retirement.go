package session

import (
	"context"
	"database/sql"
	"errors"
)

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
	return r.revokeExpected(ctx, digest, nil)
}

func (r *PostgresReader) revokeExpected(ctx context.Context, digest [32]byte, expected *SessionContext) error {
	if !expected.valid() {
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
	if expected != nil && expected.FamilyID != "" {
		var familyMatches bool
		err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM auth_session_families
			WHERE current_access_digest=$1 AND id=$2::uuid AND revoked_at IS NULL
			  AND idle_expires_at>clock_timestamp() AND absolute_expires_at>clock_timestamp())`,
			digest[:], expected.FamilyID).Scan(&familyMatches)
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
