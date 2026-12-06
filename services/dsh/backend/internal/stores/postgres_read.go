package stores

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

func (r *PostgresRepository) Read(ctx context.Context, storeID string) (Snapshot, error) {
	if strings.TrimSpace(storeID) == "" {
		return Snapshot{}, storeaccess.ErrStoreMissing
	}
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return Snapshot{}, err
	}
	defer tx.Rollback()
	if err = r.ensureStore(ctx, tx, storeID); err != nil {
		return Snapshot{}, err
	}
	snapshot, err := r.readSnapshot(ctx, tx, storeID, snapshotUnlocked)
	if err != nil {
		return Snapshot{}, err
	}
	if err = tx.Commit(); err != nil {
		return Snapshot{}, storeaccess.ErrUnknownResult
	}
	return snapshot, nil
}

// ReadAuthorized holds a canonical Store row lock while reading its current
// availability. The earlier service-level grant check cannot itself prevent
// an ownership transfer between the check and a separate snapshot query.
// This read transaction does not mutate business state, but cannot be marked
// SQL read-only because PostgreSQL row locks are required for revocation safety.
func (r *PostgresRepository) ReadAuthorized(ctx context.Context, storeID, actorID, authoritySource string) (Snapshot, error) {
	if strings.TrimSpace(storeID) == "" {
		return Snapshot{}, storeaccess.ErrStoreMissing
	}
	if !identityaccess.ValidActorID(actorID) ||
		(authoritySource != "MERCHANT_STORE_GRANT" && authoritySource != "OPERATOR_OPERATIONS") {
		return Snapshot{}, identityaccess.ErrForbidden
	}
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return Snapshot{}, err
	}
	defer tx.Rollback()
	var currentOwner string
	err = tx.QueryRowContext(ctx, `SELECT owner_actor_id FROM `+pq.QuoteIdentifier(r.schema)+`.stores WHERE id=$1 FOR SHARE`, storeID).Scan(&currentOwner)
	if errors.Is(err, sql.ErrNoRows) {
		return Snapshot{}, storeaccess.ErrStoreMissing
	}
	if err != nil {
		return Snapshot{}, normalizePgError(err)
	}
	if !identityaccess.ValidActorID(currentOwner) || (authoritySource == "MERCHANT_STORE_GRANT" && currentOwner != actorID) {
		return Snapshot{}, identityaccess.ErrForbidden
	}
	snapshot, err := r.readSnapshot(ctx, tx, storeID, snapshotSharedLock)
	if err != nil {
		return Snapshot{}, normalizePgError(err)
	}
	if err = tx.Commit(); err != nil {
		return Snapshot{}, storeaccess.ErrUnknownResult
	}
	return snapshot, nil
}

func (r *PostgresRepository) ensureStore(ctx context.Context, tx *sql.Tx, storeID string) error {
	query := "SELECT id FROM " + pq.QuoteIdentifier(r.schema) + ".stores WHERE id=$1"
	var id string
	if err := tx.QueryRowContext(ctx, query, storeID).Scan(&id); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return storeaccess.ErrStoreMissing
		}
		return err
	}
	return nil
}

type snapshotRowLock uint8

const (
	snapshotUnlocked snapshotRowLock = iota
	snapshotSharedLock
	snapshotExclusiveLock
)

func (r *PostgresRepository) readSnapshot(ctx context.Context, tx *sql.Tx, id string, rowLock snapshotRowLock) (Snapshot, error) {
	q := `SELECT store_timezone,paused_until,preparation_minutes,version,changed_by_actor,change_reason
		FROM ` + pq.QuoteIdentifier(r.schema) + `.store_operational_availability WHERE store_id=$1`
	switch rowLock {
	case snapshotUnlocked:
	case snapshotSharedLock:
		q += " FOR SHARE"
	case snapshotExclusiveLock:
		q += " FOR UPDATE"
	default:
		return Snapshot{}, storeaccess.ErrInvalidChange
	}
	var snapshot Snapshot
	snapshot.StoreID = id
	snapshot.Weekly = []WeeklyWindow{}
	var until sql.NullTime
	var prep sql.NullInt64
	err := tx.QueryRowContext(ctx, q, id).Scan(&snapshot.Timezone, &until, &prep,
		&snapshot.Version, &snapshot.ActingActorID, &snapshot.Reason)
	if errors.Is(err, sql.ErrNoRows) {
		// A real Store with no explicit schedule remains closed; there is
		// deliberately no invented 24-hour open default. Preserve the distinction
		// between an unconfigured schedule (null) and an explicit closure ([]).
		snapshot.Timezone, err = readStoreTimezone(ctx, tx.QueryRowContext, r.schema, id)
		if err != nil {
			return Snapshot{}, err
		}
		snapshot.Weekly = nil
		snapshot.Version = 1
		return snapshot, nil
	}
	if err != nil {
		return Snapshot{}, err
	}
	if !jsonwire.ValidVersion(snapshot.Version) || (prep.Valid && (prep.Int64 < 0 || prep.Int64 > 1440)) || !identityaccess.ValidActorID(snapshot.ActingActorID) {
		return Snapshot{}, storeaccess.ErrUnknownResult
	}
	if until.Valid {
		value := until.Time.UTC()
		snapshot.PausedUntil = &value
	}
	if prep.Valid {
		snapshot.PreparationMinutes = int(prep.Int64)
	}
	rows, err := tx.QueryContext(ctx, `SELECT weekday,opens_minute,closes_minute
		FROM `+pq.QuoteIdentifier(r.schema)+`.store_operational_weekly_hours WHERE store_id=$1 ORDER BY weekday,opens_minute`, id)
	if err != nil {
		return Snapshot{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var day int
		var window WeeklyWindow
		if err = rows.Scan(&day, &window.Opens, &window.Closes); err != nil {
			return Snapshot{}, err
		}
		window.Weekday = time.Weekday(day)
		snapshot.Weekly = append(snapshot.Weekly, window)
	}
	if err = rows.Err(); err != nil {
		return Snapshot{}, err
	}
	return snapshot, nil
}
