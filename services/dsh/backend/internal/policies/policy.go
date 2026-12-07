package policies

import (
	"context"
	"database/sql"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

// PostgresPolicySource reads DSH's current city-scoped Store-availability
// limits. The table has no default: until an authorized Operator Policies
// writer provisions a reviewed policy, availability mutations fail closed.
// This adapter does not grant permission to change that policy.
type PostgresPolicySource struct {
	db     *sql.DB
	schema string
}

func NewPostgresPolicySource(db *sql.DB, schema string) (*PostgresPolicySource, error) {
	if db == nil || !ownerschema.Valid(schema) {
		return nil, storeaccess.ErrInvalidChange
	}
	return &PostgresPolicySource{db: db, schema: schema}, nil
}

// Policy reads and writes bind the DSH namespace once, on the
// same transaction that owns the statement. A missing or contaminated owner
// cannot be interpreted as a valid empty policy or history.
func (s *PostgresPolicySource) beginPolicyTransaction(ctx context.Context, write bool) (*sql.Tx, error) {
	if s == nil || s.db == nil {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	options := &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true}
	if write {
		options = &sql.TxOptions{Isolation: sql.LevelReadCommitted}
	}
	tx, err := s.db.BeginTx(ctx, options)
	if err != nil {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	if err = ownerschema.BindTransaction(ctx, tx, s.schema); err != nil {
		_ = tx.Rollback()
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	return tx, nil
}

func (source *PostgresPolicySource) CurrentLimits(ctx context.Context, storeID string) (Limits, error) {
	if source == nil || source.db == nil || storeID == "" {
		return Limits{}, storeaccess.ErrPolicyUnavailable
	}

	tx, err := source.beginPolicyTransaction(ctx, false)
	if err != nil {
		return Limits{}, storeaccess.ErrPolicyUnavailable
	}
	defer tx.Rollback()
	policy, err := scanCityPolicyRow(tx.QueryRowContext(ctx, `SELECT p.city_id,p.version,p.max_pause_seconds,p.max_preparation_minutes,
        p.changed_by_actor,p.change_reason,p.updated_at
        FROM stores s
        JOIN service_cities city ON city.id = s.city_id
        JOIN store_operational_limits p ON p.city_id = city.id
        WHERE s.id=$1 AND city.active`, storeID))
	if err != nil || tx.Commit() != nil {
		return Limits{}, storeaccess.ErrPolicyUnavailable
	}
	return Limits{MaxPause: time.Duration(policy.MaxPauseSeconds) * time.Second,
		MaxPreparationMinutes: policy.MaxPreparationMinutes, Version: policy.Version}, nil
}

// CityPolicy is DSH's current, versioned Store operational policy readback.
// It is not a writable policy model or an effective Store/checkout grant.
type CityPolicy struct {
	CityID                string    `json:"cityId"`
	Version               int64     `json:"version"`
	MaxPauseSeconds       int       `json:"maxPauseSeconds"`
	MaxPreparationMinutes int       `json:"maxPreparationMinutes"`
	ChangedByActor        string    `json:"changedByActor"`
	ChangeReason          string    `json:"changeReason"`
	UpdatedAt             time.Time `json:"updatedAt"`
}

type CityPolicyReader interface {
	ReadCityPolicy(context.Context, string) (CityPolicy, error)
}

// ReadCityPolicy returns the current policy or verified absence for an active
// city. Absence is not a policy and never grants Store operational limits.
func (source *PostgresPolicySource) ReadCityPolicy(ctx context.Context, cityID string) (CityPolicy, error) {
	if source == nil || source.db == nil {
		return CityPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	if !publicid.Valid(cityID) {
		return CityPolicy{}, storeaccess.ErrInvalidChange
	}
	tx, err := source.beginPolicyTransaction(ctx, false)
	if err != nil {
		return CityPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	defer tx.Rollback()
	var current CityPolicy
	var version, pause, preparation sql.NullInt64
	var actor, reason sql.NullString
	var updated sql.NullTime
	err = tx.QueryRowContext(ctx, `SELECT city.id, p.version, p.max_pause_seconds,
		p.max_preparation_minutes, p.changed_by_actor, p.change_reason, p.updated_at
		FROM service_cities AS city
		LEFT JOIN store_operational_limits AS p ON p.city_id=city.id
		WHERE city.id=$1 AND city.active`, cityID).Scan(&current.CityID, &version, &pause, &preparation, &actor, &reason, &updated)
	if err != nil || current.CityID != cityID || tx.Commit() != nil {
		return CityPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	if !version.Valid {
		if pause.Valid || preparation.Valid || actor.Valid || reason.Valid || updated.Valid {
			return CityPolicy{}, storeaccess.ErrPolicyUnavailable
		}
		return current, nil
	}
	if !pause.Valid || !preparation.Valid || !actor.Valid || !reason.Valid || !updated.Valid ||
		pause.Int64 < 0 || pause.Int64 > 31536000 || preparation.Int64 < 0 || preparation.Int64 > 1440 {
		return CityPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	current.Version = version.Int64
	current.MaxPauseSeconds, current.MaxPreparationMinutes = int(pause.Int64), int(preparation.Int64)
	current.ChangedByActor, current.ChangeReason, current.UpdatedAt = actor.String, reason.String, updated.Time.UTC()
	if !validCityPolicyProjection(current, cityID) {
		return CityPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	return current, nil
}

// All current, historical and command projections share the owner contract.
func validCityPolicyProjection(policy CityPolicy, cityID string) bool {
	if !publicid.Valid(cityID) || policy.CityID != cityID ||
		!jsonwire.ValidVersion(policy.Version) ||
		policy.MaxPauseSeconds < 0 || policy.MaxPauseSeconds > 31536000 ||
		policy.MaxPreparationMinutes < 0 || policy.MaxPreparationMinutes > 1440 ||
		!identityaccess.ValidActorID(policy.ChangedByActor) ||
		!canonicalPolicyReason(policy.ChangeReason, false) || policy.UpdatedAt.IsZero() {
		return false
	}
	_, err := policy.UpdatedAt.MarshalJSON()
	return err == nil
}

func scanCityPolicyRow(row interface{ Scan(...any) error }) (CityPolicy, error) {
	var policy CityPolicy
	if err := row.Scan(&policy.CityID, &policy.Version, &policy.MaxPauseSeconds,
		&policy.MaxPreparationMinutes, &policy.ChangedByActor, &policy.ChangeReason,
		&policy.UpdatedAt); err != nil {
		return CityPolicy{}, err
	}
	policy.UpdatedAt = policy.UpdatedAt.UTC()
	if !validCityPolicyProjection(policy, policy.CityID) {
		return CityPolicy{}, storeaccess.ErrPolicyUnavailable
	}
	return policy, nil
}

type Limits struct {
	MaxPause              time.Duration
	MaxPreparationMinutes int
	Version               int64
}
