package session

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

var (
	ErrMerchantAlreadyProvisioned = errors.New("merchant role is already provisioned")
	ErrVerificationRequired       = errors.New("current customer has no verified Identity proof")
)

// MerchantAdmitter is implemented only by the Identity owner. The source
// session digest is not a user ID: the owner resolves and locks that actor.
type MerchantAdmitter interface {
	AdmitMerchant(context.Context, [32]byte) (IssuedRoleSession, error)
}

// MerchantSessionResumer lets an already verified Customer obtain a fresh
// Merchant credential only when the same actor already has ACTIVE standing.
type MerchantSessionResumer interface {
	ResumeMerchant(context.Context, [32]byte) (IssuedRoleSession, error)
}

var ErrMerchantNotActive = errors.New("active merchant role unavailable")

func (v *Verifier) ResumeMerchant(ctx context.Context, authorization string) (IssuedRoleSession, error) {
	digest, err := bearerDigest(authorization)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	if v == nil || v.reader == nil {
		return IssuedRoleSession{}, errors.New("identity merchant session owner unavailable")
	}
	owner, ok := v.reader.(MerchantSessionResumer)
	if !ok {
		return IssuedRoleSession{}, errors.New("identity merchant session writer unavailable")
	}
	return owner.ResumeMerchant(ctx, digest)
}

func (v *Verifier) AdmitMerchant(ctx context.Context, authorization string) (IssuedRoleSession, error) {
	digest, err := bearerDigest(authorization)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	if v == nil || v.reader == nil {
		return IssuedRoleSession{}, errors.New("identity admission owner unavailable")
	}
	owner, ok := v.reader.(MerchantAdmitter)
	if !ok {
		return IssuedRoleSession{}, errors.New("identity merchant admission owner unavailable")
	}
	return owner.AdmitMerchant(ctx, digest)
}

// AdmitMerchant is an isolated Identity owner command, never DSH Store
// registration. A current, verified Customer bearer is mandatory. Locking
// the actor and source session plus a unique role key permits one admission
// under contention and prevents disabled roles from self-reactivating.
func (r *PostgresReader) AdmitMerchant(ctx context.Context, sourceDigest [32]byte) (IssuedRoleSession, error) {
	tx, err := r.begin(ctx, false)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	defer tx.Rollback()

	actorID, actorVersion, err := lockVerifiedCustomer(ctx, tx, sourceDigest)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	merchantRoleVersion, err := provisionMerchantRoleTx(ctx, tx, actorID)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	return issueRoleSessionTx(ctx, tx, actorID, "merchant", actorVersion, merchantRoleVersion)
}

func provisionMerchantRoleTx(ctx context.Context, tx *sql.Tx, actorID string) (int64, error) {
	var version int64
	err := tx.QueryRowContext(ctx, `INSERT INTO actor_roles(actor_id,role,status)
        VALUES ($1,'merchant','ACTIVE')
        ON CONFLICT (actor_id,role) DO NOTHING
        RETURNING version`, actorID).Scan(&version)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrMerchantAlreadyProvisioned
	}
	return version, err
}

// ResumeMerchant revalidates the verified Customer and their active Merchant
// role before issuing an independent Merchant session. Lock both owner records
// so session issuance is serialized with actor and role changes.
func (r *PostgresReader) ResumeMerchant(ctx context.Context, sourceDigest [32]byte) (IssuedRoleSession, error) {
	tx, err := r.begin(ctx, false)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	defer tx.Rollback()
	actorID, actorVersion, err := lockVerifiedCustomer(ctx, tx, sourceDigest)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	merchantRoleVersion, err := lockActiveMerchantRole(ctx, tx, actorID)
	if err != nil {
		return IssuedRoleSession{}, err
	}
	return issueRoleSessionTx(ctx, tx, actorID, "merchant", actorVersion, merchantRoleVersion)
}

func lockActiveMerchantRole(ctx context.Context, tx *sql.Tx, actorID string) (int64, error) {
	var version int64
	err := tx.QueryRowContext(ctx, `SELECT version FROM actor_roles
        WHERE actor_id=$1 AND role='merchant' AND status='ACTIVE'
        FOR NO KEY UPDATE`, actorID).Scan(&version)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrMerchantNotActive
	}
	return version, err
}

// lockVerifiedCustomer validates the source credential after the database
// actor, role and session locks are held. Transaction-start CURRENT_TIMESTAMP
// is not sufficient: a token can expire while a writer waits on a lock.
// Use the canonical PostgreSQL clock AFTER the wait, not the application clock.
func lockVerifiedCustomer(ctx context.Context, tx *sql.Tx, sourceDigest [32]byte) (string, int64, error) {
	if err := lockAccessActorTx(ctx, tx, sourceDigest); err != nil {
		return "", 0, err
	}
	var actorID string
	var actorVersion int64
	var verification sql.NullTime
	var issuedAt, expiresAt, currentDBTime time.Time
	err := tx.QueryRowContext(ctx, `SELECT a.id,a.auth_version,a.verified_at,s.issued_at,s.expires_at
        FROM auth_sessions AS s
        JOIN actors AS a ON a.id=s.actor_id
        JOIN actor_roles AS ar ON ar.actor_id=s.actor_id AND ar.role=s.role
        WHERE s.token_digest=$1 AND s.role='customer'
          AND s.revoked_at IS NULL
          AND a.status='ACTIVE' AND ar.status='ACTIVE'
          AND s.actor_version=a.auth_version AND s.role_version=ar.version
        FOR UPDATE OF s FOR NO KEY UPDATE OF a, ar`, sourceDigest[:]).
		Scan(&actorID, &actorVersion, &verification, &issuedAt, &expiresAt)
	if errors.Is(err, sql.ErrNoRows) {
		return "", 0, ErrUnauthorized
	}
	if err != nil {
		return "", 0, err
	}
	if err = tx.QueryRowContext(ctx, "SELECT clock_timestamp()").Scan(&currentDBTime); err != nil {
		return "", 0, err
	}
	if err := validateVerifiedCustomerAt(verification, issuedAt, expiresAt, currentDBTime); err != nil {
		return "", 0, err
	}
	return actorID, actorVersion, nil
}

// validateVerifiedCustomerAt compares trusted timestamps, never a caller's
// clock. An expired or not-yet-issued source credential cannot mint a role
// session, even if the SQL transaction began before a row-lock wait.
func validateVerifiedCustomerAt(verification sql.NullTime, issuedAt, expiresAt, dbNow time.Time) error {
	if dbNow.Before(issuedAt) || !dbNow.Before(expiresAt) {
		return ErrUnauthorized
	}
	if !verification.Valid || verification.Time.After(dbNow) {
		return ErrVerificationRequired
	}
	return nil
}
