package storeavailability

import (
	"context"
	"database/sql"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

const maxCityPolicyVersion int64 = 9007199254740991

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
		return nil, ErrInvalidChange
	}
	return &PostgresPolicySource{db: db, schema: schema}, nil
}

func (source *PostgresPolicySource) CurrentLimits(ctx context.Context, storeID string) (Limits, error) {
	if source == nil || source.db == nil || storeID == "" {
		return Limits{}, ErrPolicyUnavailable
	}

	policy, err := scanCityPolicyRow(source.db.QueryRowContext(ctx, `SELECT p.city_id,p.version,p.max_pause_seconds,p.max_preparation_minutes,
        p.changed_by_actor,p.change_reason,p.updated_at
        FROM `+pq.QuoteIdentifier(source.schema)+`.stores s
        JOIN `+pq.QuoteIdentifier(source.schema)+`.service_cities city ON city.id = s.city_id
        JOIN `+pq.QuoteIdentifier(source.schema)+`.store_operational_limits p ON p.city_id = city.id
        WHERE s.id=$1 AND city.active`, storeID))
	if err != nil {
		return Limits{}, ErrPolicyUnavailable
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

// ReadCityPolicy reads only an active city with an explicitly provisioned DSH
// policy. No migration defaults and no direct Operator writes are introduced.
func (source *PostgresPolicySource) ReadCityPolicy(ctx context.Context, cityID string) (CityPolicy, error) {
	if source == nil || source.db == nil {
		return CityPolicy{}, ErrPolicyUnavailable
	}
	if !publicid.Valid(cityID) {
		return CityPolicy{}, ErrInvalidChange
	}
	current, err := scanCityPolicyRow(source.db.QueryRowContext(ctx, `SELECT p.city_id, p.version, p.max_pause_seconds,
		p.max_preparation_minutes, p.changed_by_actor, p.change_reason, p.updated_at
		FROM `+pq.QuoteIdentifier(source.schema)+`.service_cities AS city
		JOIN `+pq.QuoteIdentifier(source.schema)+`.store_operational_limits AS p ON p.city_id=city.id
		WHERE city.id=$1 AND city.active`, cityID))
	if err != nil || current.CityID != cityID {
		return CityPolicy{}, ErrPolicyUnavailable
	}
	return current, nil
}

// All current, historical and command projections share the owner contract.
func validCityPolicyProjection(policy CityPolicy, cityID string) bool {
	if !publicid.Valid(cityID) || policy.CityID != cityID ||
		policy.Version < 1 || policy.Version > maxCityPolicyVersion ||
		policy.MaxPauseSeconds < 0 || policy.MaxPauseSeconds > 31536000 ||
		policy.MaxPreparationMinutes < 0 || policy.MaxPreparationMinutes > 1440 ||
		!identityaccess.ValidActorID(policy.ChangedByActor) ||
		!utf8.ValidString(policy.ChangeReason) || policy.ChangeReason == "" ||
		strings.TrimSpace(policy.ChangeReason) != policy.ChangeReason ||
		utf8.RuneCountInString(policy.ChangeReason) > 300 || policy.UpdatedAt.IsZero() {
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
		return CityPolicy{}, ErrPolicyUnavailable
	}
	return policy, nil
}
