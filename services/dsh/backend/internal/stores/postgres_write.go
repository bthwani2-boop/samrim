package stores

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

func commandHash(c AuthorizedChange) (string, error) {
	encoded, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	hash := sha256.Sum256(encoded)
	return hex.EncodeToString(hash[:]), nil
}

// ReplayAuthorized preserves the existing persisted hash format. Historical
// policy/timezone bindings come from the immutable audit and result, never from
// today's mutable settings or caller claims. A missing/corrupt audit fails closed.
func (r *PostgresRepository) ReplayAuthorized(ctx context.Context, c AuthorizedChange) (Snapshot, bool, error) {
	if c.StoreID == "" || !identityaccess.ValidActorID(c.ActorID) || !publicid.ValidOperation(c.OperationID) ||
		(c.AuthoritySource != "MERCHANT_STORE_GRANT" && c.AuthoritySource != "OPERATOR_OPERATIONS") {
		return Snapshot{}, false, identityaccess.ErrForbidden
	}
	if !validAvailabilityExpectedVersion(c.ExpectedVersion) {
		return Snapshot{}, false, storeaccess.ErrInvalidChange
	}
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return Snapshot{}, false, err
	}
	defer tx.Rollback()
	var owner string
	err = tx.QueryRowContext(ctx, `SELECT owner_actor_id FROM `+pq.QuoteIdentifier(r.schema)+`.stores WHERE id=$1 FOR SHARE`, c.StoreID).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return Snapshot{}, false, storeaccess.ErrStoreMissing
	}
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	if !identityaccess.ValidActorID(owner) || (c.AuthoritySource == "MERCHANT_STORE_GRANT" && owner != c.ActorID) {
		return Snapshot{}, false, identityaccess.ErrForbidden
	}
	historical, found, err := r.readHistoricalReceipt(ctx, tx, c)
	if err != nil || !found {
		return historical, found, err
	}
	if err = tx.Commit(); err != nil {
		return Snapshot{}, false, storeaccess.ErrUnknownResult
	}
	return historical, true, nil
}

// Both the reconciliation read and the locked write path require the same
// immutable command and audit evidence. Historical hashes are never changed.
func (r *PostgresRepository) readHistoricalReceipt(ctx context.Context, tx *sql.Tx, c AuthorizedChange) (Snapshot, bool, error) {
	var hash string
	var encoded, audited []byte
	var policyVersion sql.NullInt64
	var resultingVersion int64
	var auditActor, auditAuthority sql.NullString
	err := tx.QueryRowContext(ctx, `SELECT c.request_hash,c.resulting_version,c.result_snapshot,a.after_snapshot,
		a.policy_version,a.acting_actor_id,a.authority_source
		FROM `+pq.QuoteIdentifier(r.schema)+`.store_operational_commands c LEFT JOIN `+pq.QuoteIdentifier(r.schema)+`.store_operational_audit a
		ON a.store_id=c.store_id AND a.operation_id=c.operation_id
		WHERE c.store_id=$1 AND c.operation_id=$2`, c.StoreID, c.OperationID).
		Scan(&hash, &resultingVersion, &encoded, &audited, &policyVersion, &auditActor, &auditAuthority)
	if errors.Is(err, sql.ErrNoRows) {
		return Snapshot{}, false, nil
	}
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	var historical Snapshot
	if json.Unmarshal(encoded, &historical) != nil || !bytes.Equal(encoded, audited) ||
		historical.StoreID != c.StoreID || historical.Version < 2 || !jsonwire.ValidVersion(historical.Version) ||
		historical.Version != resultingVersion || historical.Timezone == "" ||
		historical.PreparationMinutes < 0 || historical.PreparationMinutes > 1440 ||
		!policyVersion.Valid || !jsonwire.ValidVersion(policyVersion.Int64) || !auditActor.Valid || !auditAuthority.Valid ||
		!identityaccess.ValidActorID(auditActor.String) || historical.ActingActorID != auditActor.String {
		return Snapshot{}, false, storeaccess.ErrUnknownResult
	}
	if auditActor.String != c.ActorID || auditAuthority.String != c.AuthoritySource ||
		(c.Timezone != "" && c.Timezone != historical.Timezone) {
		return Snapshot{}, false, storeaccess.ErrOperationConflict
	}
	c.Timezone, c.PolicyVersion = historical.Timezone, policyVersion.Int64
	wantHash, err := commandHash(c)
	if err != nil {
		return Snapshot{}, false, err
	}
	if wantHash != hash {
		return Snapshot{}, false, storeaccess.ErrOperationConflict
	}
	if !validAvailabilityExpectedVersion(c.ExpectedVersion) || historical.Version != c.ExpectedVersion+1 {
		return Snapshot{}, false, storeaccess.ErrUnknownResult
	}
	return historical, true, nil
}

// Apply reconciles a PostgreSQL serialization race or uncertain commit without
// reapplying effects. Only an identically-bound durable operation is replayed;
// a truly stale expected version remains a conflict.
func (r *PostgresRepository) Apply(ctx context.Context, c AuthorizedChange) (Snapshot, bool, error) {
	if !validAvailabilityExpectedVersion(c.ExpectedVersion) || c.PreparationMinutes < 0 || c.PreparationMinutes > 1440 {
		return Snapshot{}, false, storeaccess.ErrInvalidChange
	}
	hash, err := commandHash(c)
	if err != nil {
		return Snapshot{}, false, err
	}
	out, replay, err := r.applyOnce(ctx, c, hash)
	if err == nil {
		return out, replay, nil
	}
	if !errors.Is(err, ErrVersionConflict) && !errors.Is(err, storeaccess.ErrUnknownResult) {
		return Snapshot{}, false, err
	}
	// Reconciliation is another private owner read: a concurrent ownership
	// transfer between rollback and recovery must not expose historical state.
	committed, found, lookupErr := r.ReplayAuthorized(ctx, c)
	if errors.Is(lookupErr, storeaccess.ErrOperationConflict) || errors.Is(lookupErr, identityaccess.ErrForbidden) || errors.Is(lookupErr, storeaccess.ErrStoreMissing) {
		return Snapshot{}, false, lookupErr
	}
	if lookupErr != nil {
		return Snapshot{}, false, storeaccess.ErrUnknownResult
	}
	if found {
		return committed, true, nil
	}
	return Snapshot{}, false, err
}

// requireCurrentStoreAuthority locks both Store and City in the mutation
// transaction. A previously read grant is never sufficient at commit time.
func (r *PostgresRepository) requireCurrentStoreAuthority(ctx context.Context, tx *sql.Tx, c AuthorizedChange) error {
	if c.AuthoritySource != "MERCHANT_STORE_GRANT" && c.AuthoritySource != "OPERATOR_OPERATIONS" {
		return identityaccess.ErrForbidden
	}
	var currentOwner string
	var authoritativeTimezone sql.NullString
	err := tx.QueryRowContext(ctx, `SELECT s.owner_actor_id, city.timezone_name
		FROM `+pq.QuoteIdentifier(r.schema)+`.stores s JOIN `+pq.QuoteIdentifier(r.schema)+`.service_cities city ON city.id=s.city_id
		WHERE s.id=$1 FOR SHARE OF s,city`, c.StoreID).
		Scan(&currentOwner, &authoritativeTimezone)
	if errors.Is(err, sql.ErrNoRows) {
		return storeaccess.ErrStoreMissing
	}
	if err != nil {
		return normalizePgError(err)
	}
	if !identityaccess.ValidActorID(currentOwner) || (c.AuthoritySource == "MERCHANT_STORE_GRANT" && currentOwner != c.ActorID) {
		return identityaccess.ErrForbidden
	}
	if !authoritativeTimezone.Valid || authoritativeTimezone.String != c.Timezone {
		return ErrInvalidTimezone
	}
	if _, err = loadStoreTimezone(c.Timezone); err != nil {
		return ErrInvalidTimezone
	}
	return nil
}

// requireCurrentStorePolicy validates the locked, owner-authored policy
// without trusting caller-provided pause or preparation bounds.
func (r *PostgresRepository) requireCurrentStorePolicy(ctx context.Context, tx *sql.Tx, c AuthorizedChange) error {
	var livePolicyVersion int64
	var maxPauseSeconds, maxPreparationMinutes int
	var databaseNow time.Time
	err := tx.QueryRowContext(ctx, `SELECT p.version, p.max_pause_seconds, p.max_preparation_minutes, clock_timestamp()
		FROM `+pq.QuoteIdentifier(r.schema)+`.stores s
		JOIN `+pq.QuoteIdentifier(r.schema)+`.service_cities city ON city.id=s.city_id
		JOIN `+pq.QuoteIdentifier(r.schema)+`.store_operational_limits p ON p.city_id=city.id
		WHERE s.id=$1 AND city.active FOR SHARE OF p`, c.StoreID).
		Scan(&livePolicyVersion, &maxPauseSeconds, &maxPreparationMinutes, &databaseNow)
	if errors.Is(err, sql.ErrNoRows) {
		return storeaccess.ErrPolicyUnavailable
	}
	if err != nil {
		return normalizePgError(err)
	}
	if !jsonwire.ValidVersion(c.PolicyVersion) || !jsonwire.ValidVersion(livePolicyVersion) || maxPauseSeconds < 0 ||
		maxPauseSeconds > 31536000 || maxPreparationMinutes < 0 || maxPreparationMinutes > 1440 {
		return storeaccess.ErrPolicyUnavailable
	}
	if livePolicyVersion != c.PolicyVersion {
		return storeaccess.ErrPolicyVersionConflict
	}
	if c.PreparationMinutes < 0 || c.PreparationMinutes > maxPreparationMinutes {
		return storeaccess.ErrInvalidChange
	}
	if c.PausedUntil != nil {
		pauseFor := c.PausedUntil.Sub(databaseNow)
		if maxPauseSeconds == 0 || pauseFor <= 0 || pauseFor > time.Duration(maxPauseSeconds)*time.Second {
			return storeaccess.ErrInvalidChange
		}
	}
	return nil
}

func (r *PostgresRepository) applyOnce(ctx context.Context, c AuthorizedChange, hash string) (Snapshot, bool, error) {
	if c.StoreID == "" || !identityaccess.ValidActorID(c.ActorID) || !publicid.ValidOperation(c.OperationID) {
		return Snapshot{}, false, storeaccess.ErrInvalidChange
	}
	if err := ValidateSchedule(c.Weekly); err != nil {
		return Snapshot{}, false, err
	}
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return Snapshot{}, false, err
	}
	defer tx.Rollback()
	// Lock canonical Store/City authority in the same serializable transaction;
	// a concurrent ownership transfer or timezone change must fail closed.
	if err = r.requireCurrentStoreAuthority(ctx, tx, c); err != nil {
		return Snapshot{}, false, err
	}
	// Reconcile first, before new-write validation or initial-row insertion.
	// This also handles a concurrent identical operation without bypassing audit.
	previous, found, err := r.readHistoricalReceipt(ctx, tx, c)
	if err != nil {
		return Snapshot{}, false, err
	}
	if found {
		if err = tx.Commit(); err != nil {
			return Snapshot{}, false, storeaccess.ErrUnknownResult
		}
		return previous, true, nil
	}
	if !c.pauseFitsStorage() {
		return Snapshot{}, false, storeaccess.ErrInvalidChange
	}
	// A first Store update creates an explicitly closed schedule record,
	// inside the same transaction as the first authorized operation.
	_, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(r.schema)+`.store_operational_availability
		(store_id,store_timezone,changed_by_actor,change_reason)
		VALUES ($1,$2,$3,$4) ON CONFLICT (store_id) DO NOTHING`,
		c.StoreID, c.Timezone, c.ActorID, "Initial Store availability configuration")
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	before, err := r.readSnapshot(ctx, tx, c.StoreID, snapshotExclusiveLock)
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	if before.Version != c.ExpectedVersion {
		return Snapshot{}, false, ErrVersionConflict
	}
	// Hold the DSH policy lock through commit, so policy edits cannot make
	// an authorized Store change retroactively valid or invalid.
	if err = r.requireCurrentStorePolicy(ctx, tx, c); err != nil {
		return Snapshot{}, false, err
	}
	version := before.Version + 1
	_, err = tx.ExecContext(ctx, `UPDATE `+pq.QuoteIdentifier(r.schema)+`.store_operational_availability SET
		store_timezone=$2,paused_until=$3,preparation_minutes=$4,version=$5,
		changed_by_actor=$6,change_reason=$7,updated_at=now()
		WHERE store_id=$1`, c.StoreID, c.Timezone, c.PausedUntil,
		c.PreparationMinutes, version, c.ActorID, c.Reason)
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	_, err = tx.ExecContext(ctx, "DELETE FROM "+pq.QuoteIdentifier(r.schema)+".store_operational_weekly_hours WHERE store_id=$1", c.StoreID)
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	for _, window := range c.Weekly {
		_, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(r.schema)+`.store_operational_weekly_hours
			(store_id,weekday,opens_minute,closes_minute) VALUES($1,$2,$3,$4)`,
			c.StoreID, int(window.Weekday), window.Opens, window.Closes)
		if err != nil {
			return Snapshot{}, false, normalizePgError(err)
		}
	}
	// Construct the receipt and immutable audit from the actual stored rows,
	// not a second in-memory representation of the submitted command.
	after, err := r.readSnapshot(ctx, tx, c.StoreID, snapshotExclusiveLock)
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	if after.Version != version || (after.PausedUntil == nil) != (c.PausedUntil == nil) ||
		(after.PausedUntil != nil && !after.PausedUntil.Equal(*c.PausedUntil)) {
		return Snapshot{}, false, storeaccess.ErrUnknownResult
	}
	beforeJSON, err := json.Marshal(before)
	if err != nil {
		return Snapshot{}, false, err
	}
	afterJSON, err := json.Marshal(after)
	if err != nil {
		return Snapshot{}, false, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(r.schema)+`.store_operational_commands
		(store_id,operation_id,request_hash,resulting_version,result_snapshot)
		VALUES ($1,$2,$3,$4,$5)`,
		c.StoreID, c.OperationID, hash, after.Version, afterJSON)
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(r.schema)+`.store_operational_audit
		(store_id,operation_id,acting_actor_id,authority_source,reason,before_snapshot,after_snapshot,policy_version)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
		c.StoreID, c.OperationID, c.ActorID, c.AuthoritySource, c.Reason, beforeJSON, afterJSON, c.PolicyVersion)
	if err != nil {
		return Snapshot{}, false, normalizePgError(err)
	}
	if err = tx.Commit(); err != nil {
		return Snapshot{}, false, storeaccess.ErrUnknownResult
	}
	return after, false, nil
}
