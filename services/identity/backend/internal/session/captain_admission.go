package session

import (
	"context"
	"database/sql"
	"errors"
)

// CaptainAdmission only issues Identity Captain credentials to the same
// verified Customer when DSH confirms current approved operational standing.
// A Store affiliation or client UI state is not an admission authority.
type CaptainAdmission struct {
	owner    *PostgresReader
	standing CaptainStandingVerifier
}

var (
	ErrCaptainRoleAlreadyProvisioned = errors.New("Captain role already provisioned")
	ErrCaptainRoleNotActive          = errors.New("Captain role not active")
)

func NewCaptainAdmission(owner *PostgresReader, standing CaptainStandingVerifier) *CaptainAdmission {
	return &CaptainAdmission{owner: owner, standing: standing}
}

func (a *CaptainAdmission) enter(ctx context.Context, bearer string, resume bool) (IssuedRoleSession, error) {
	digest, checkedActorID, err := a.checkStanding(ctx, bearer)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	// Re-lock and revalidate the credential after the external owner call.
	// A revoked, expired, cross-actor or suspended source cannot mint a role.
	tx, err := a.owner.begin(ctx, false)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	defer tx.Rollback()
	actorID, actorVersion, err := lockVerifiedCustomer(ctx, tx, digest)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	if actorID != checkedActorID {
		return IssuedRoleSession{}, ErrUnauthorized
	}
	roleVersion, err := lockCaptainRole(ctx, tx, actorID, resume)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	return issueRoleSessionTx(ctx, tx, actorID, "captain", actorVersion, roleVersion)
}

func (a *CaptainAdmission) checkStanding(ctx context.Context, bearer string) ([32]byte, string, error) {
	digest, err := bearerDigest(bearer)
	if err != nil {
		return [32]byte{}, "", err
	}
	if a == nil || a.owner == nil || a.standing == nil {
		return [32]byte{}, "", errors.New("Captain Identity and DSH owners required")
	}
	// Identify the currently verified Customer in a short owner transaction.
	// Never hold this connection or any actor/session FOR UPDATE locks while
	// contacting DSH: its independent check may need a second connection.
	preflight, err := a.owner.begin(ctx, false)
	if err != nil {
		return [32]byte{}, "", err
	}
	checkedActorID, _, verifyErr := lockVerifiedCustomer(ctx, preflight, digest)
	rollbackErr := preflight.Rollback()
	if verifyErr != nil {
		return [32]byte{}, "", verifyErr
	}
	if rollbackErr != nil {
		return [32]byte{}, "", rollbackErr
	}
	// DSH checks the same actor and current operational standing, not a caller
	// claim. No Identity write transaction is open during this owner call.
	if err = a.standing.Approved(ctx, bearer[len("Bearer "):], checkedActorID); err != nil {
		return [32]byte{}, "", err
	}
	return digest, checkedActorID, nil
}

func lockCaptainRole(ctx context.Context, tx *sql.Tx, actorID string, resume bool) (int64, error) {
	var roleVersion int64
	if resume {
		err := tx.QueryRowContext(ctx, `SELECT version FROM actor_roles
			WHERE actor_id=$1 AND role='captain' AND status='ACTIVE'
			FOR NO KEY UPDATE`, actorID).Scan(&roleVersion)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, ErrCaptainRoleNotActive
		}
		if err != nil {
			return 0, err
		}
		return roleVersion, retireRoleSessionsTx(ctx, tx, actorID, "captain")
	}
	err := tx.QueryRowContext(ctx, `INSERT INTO actor_roles(actor_id,role,status)
		VALUES($1,'captain','ACTIVE') ON CONFLICT(actor_id,role) DO NOTHING
		RETURNING version`, actorID).Scan(&roleVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrCaptainRoleAlreadyProvisioned
	}
	return roleVersion, err
}

func (a *CaptainAdmission) Admit(ctx context.Context, bearer string) (IssuedRoleSession, error) {
	return a.enter(ctx, bearer, false)
}

func (a *CaptainAdmission) Resume(ctx context.Context, bearer string) (IssuedRoleSession, error) {
	return a.enter(ctx, bearer, true)
}
