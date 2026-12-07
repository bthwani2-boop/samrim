package session

import (
	"context"
	"database/sql"
	"time"
)

// IssuedRoleSession is returned once by the canonical Identity owner. The
// bearer is never stored raw, never logged, and never put in a URL or cookie.
type IssuedRoleSession struct {
	AccessToken      string    `json:"accessToken"`
	SessionExpiresAt time.Time `json:"sessionExpiresAt"`
}

// issueRoleSessionTx is the single native role-session issuer. The caller owns
// the actor/role locks and transaction; only the digest is persisted. The raw
// credential is returned only after the transaction commits.
func issueRoleSessionTx(ctx context.Context, tx *sql.Tx, actorID, role string, actorVersion, roleVersion int64) (IssuedRoleSession, error) {
	token, digest, err := randomPersistentToken()
	if err != nil {
		return IssuedRoleSession{}, err
	}
	var expiry time.Time
	err = tx.QueryRowContext(ctx, `INSERT INTO auth_sessions
        (token_digest,actor_id,role,actor_version,role_version,issued_at,expires_at)
        VALUES ($1,$2,$3,$4,$5,clock_timestamp(),clock_timestamp()+interval '30 minutes')
        RETURNING expires_at`, digest[:], actorID, role, actorVersion, roleVersion).
		Scan(&expiry)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	if err = tx.Commit(); err != nil {
		return IssuedRoleSession{}, err
	}
	return IssuedRoleSession{
		AccessToken:      token,
		SessionExpiresAt: expiry,
	}, nil
}
