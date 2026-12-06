package storeavailability

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

// CityFulfillmentPolicy is the city/relation ceiling, not Store admission,
// actual availability, an accepted financial agreement or a payable quote.
type CityFulfillmentPolicy struct {
	CityID         string     `json:"cityId"`
	Relation       string     `json:"relation"`
	Version        int64      `json:"version"`
	AllowedModes   []string   `json:"allowedModes"`
	ChangedByActor string     `json:"changedByActor,omitempty"`
	Reason         string     `json:"reason,omitempty"`
	UpdatedAt      *time.Time `json:"updatedAt,omitempty"`
}

type cityFulfillmentPolicyOwner interface {
	ReadCityFulfillmentPolicy(context.Context, string, string) (CityFulfillmentPolicy, error)
	ApplyCityFulfillmentPolicy(context.Context, string, string, string, string, int64, []string, string) (CityFulfillmentPolicy, bool, error)
}

func canonicalFulfillmentModes(modes []string) ([]string, bool) {
	if modes == nil || len(modes) > 3 {
		return nil, false
	}
	ordered := make([]string, 0, len(modes))
	for _, mode := range []string{"BTHWANI_CAPTAIN", "PARTNER_CAPTAIN", "CUSTOMER_PICKUP"} {
		if slices.Contains(modes, mode) {
			ordered = append(ordered, mode)
		}
	}
	return ordered, len(ordered) == len(modes)
}

func (source *PostgresPolicySource) beginFulfillmentPolicy(ctx context.Context, write bool) (*sql.Tx, error) {
	if source == nil || source.db == nil || !ownerschema.Isolated(source.schema) {
		return nil, ErrPolicyUnavailable
	}
	options := &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true}
	if write {
		options = &sql.TxOptions{Isolation: sql.LevelReadCommitted}
	}
	tx, err := source.db.BeginTx(ctx, options)
	if err != nil {
		return nil, ErrPolicyUnavailable
	}
	var database, principal string
	if err := tx.QueryRowContext(ctx, "SELECT current_database(),current_user").Scan(&database, &principal); err != nil || !IsolatedCheckoutPrincipal(database, principal) {
		_ = tx.Rollback()
		return nil, ErrPolicyUnavailable
	}
	return tx, nil
}

func validFulfillmentReason(reason string) bool {
	return utf8.ValidString(reason) && reason != "" && strings.TrimSpace(reason) == reason &&
		utf8.RuneCountInString(reason) <= 300 && !strings.ContainsFunc(reason, unicode.IsControl)
}

// One owner projection contract for SQL reads, checkout evidence and HTTP.
func validFulfillmentProjection(policy CityFulfillmentPolicy, city, relation string) bool {
	if !publicid.Valid(city) || !validRegistrationRelation(relation) ||
		policy.CityID != city || policy.Relation != relation {
		return false
	}
	modes, valid := canonicalFulfillmentModes(policy.AllowedModes)
	if !valid || !slices.Equal(modes, policy.AllowedModes) {
		return false
	}
	if policy.Version == 0 {
		return len(modes) == 0 && policy.ChangedByActor == "" && policy.Reason == "" && policy.UpdatedAt == nil
	}
	if policy.Version < 1 || policy.Version > maxOperationalVersion ||
		!identityaccess.ValidActorID(policy.ChangedByActor) || !validFulfillmentReason(policy.Reason) ||
		policy.UpdatedAt == nil || policy.UpdatedAt.IsZero() {
		return false
	}
	_, err := policy.UpdatedAt.MarshalJSON()
	return err == nil
}

func admitFulfillmentChange(actor, city, relation, operation string, expected int64, modes []string, rawReason string) ([]string, string, bool) {
	if !utf8.ValidString(rawReason) || utf8.RuneCountInString(rawReason) > 300 ||
		!identityaccess.ValidActorID(actor) || !publicid.Valid(city) ||
		!validRegistrationRelation(relation) || !operationIDRule.MatchString(operation) ||
		expected < 0 || expected >= maxOperationalVersion {
		return nil, "", false
	}
	normalized, valid := canonicalFulfillmentModes(modes)
	reason := strings.TrimSpace(rawReason)
	if !valid || !validFulfillmentReason(reason) {
		return nil, "", false
	}
	return normalized, reason, true
}

func matchesFulfillmentChange(policy CityFulfillmentPolicy, actor, city, relation string, expected int64, modes []string, reason string) bool {
	return expected >= 0 && expected < maxOperationalVersion &&
		validFulfillmentProjection(policy, city, relation) && policy.Version == expected+1 &&
		policy.ChangedByActor == actor && policy.Reason == reason && slices.Equal(policy.AllowedModes, modes)
}

func scanFulfillmentPolicy(row *sql.Row, city, relation string) (CityFulfillmentPolicy, error) {
	var policy CityFulfillmentPolicy
	var recorded time.Time
	if err := row.Scan(&policy.CityID, &policy.Relation, &policy.Version, pq.Array(&policy.AllowedModes), &policy.ChangedByActor, &policy.Reason, &recorded); err != nil {
		return CityFulfillmentPolicy{}, err
	}
	recorded = recorded.UTC()
	policy.UpdatedAt = &recorded
	if policy.Version == 0 || !validFulfillmentProjection(policy, city, relation) {
		return CityFulfillmentPolicy{}, ErrPolicyUnavailable
	}
	return policy, nil
}

func currentFulfillmentPolicy(ctx context.Context, tx *sql.Tx, schema, city, relation string) (CityFulfillmentPolicy, error) {
	row := tx.QueryRowContext(ctx, `SELECT city_id,relation,version,allowed_modes,acting_actor_id,reason,recorded_at
		FROM `+pq.QuoteIdentifier(schema)+`.city_fulfillment_policy_versions WHERE city_id=$1 AND relation=$2 ORDER BY version DESC LIMIT 1`, city, relation)
	policy, err := scanFulfillmentPolicy(row, city, relation)
	if errors.Is(err, sql.ErrNoRows) {
		return CityFulfillmentPolicy{CityID: city, Relation: relation, AllowedModes: []string{}}, nil
	}
	return policy, err
}

type CityFulfillmentEvidence struct {
	StoreRelation string `json:"storeRelation"`
	Status        string `json:"status"`
	Version       int64  `json:"version,omitempty"`
}

// ReadCityFulfillmentEvidence projects the ceiling for the selected mode in
// the caller's admitted DSH snapshot.
func ReadCityFulfillmentEvidence(ctx context.Context, tx *sql.Tx, schema, city, relation, mode string) (CityFulfillmentEvidence, error) {
	policy, err := currentFulfillmentPolicy(ctx, tx, schema, city, relation)
	if err != nil {
		return CityFulfillmentEvidence{}, err
	}
	evidence := CityFulfillmentEvidence{StoreRelation: relation, Status: "UNCONFIGURED", Version: policy.Version}
	if policy.Version > 0 {
		evidence.Status = "DENIED_BY_CITY_POLICY"
		if slices.Contains(policy.AllowedModes, mode) {
			evidence.Status = "ALLOWED_BY_CITY_POLICY"
		}
	}
	return evidence, nil
}

func (source *PostgresPolicySource) ReadCityFulfillmentPolicy(ctx context.Context, city, relation string) (CityFulfillmentPolicy, error) {
	if !publicid.Valid(city) || !validRegistrationRelation(relation) {
		return CityFulfillmentPolicy{}, ErrInvalidChange
	}
	tx, err := source.beginFulfillmentPolicy(ctx, false)
	if err != nil {
		return CityFulfillmentPolicy{}, err
	}
	defer tx.Rollback()
	var active bool
	if err := tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(source.schema)+".service_cities WHERE id=$1", city).Scan(&active); err != nil || !active {
		return CityFulfillmentPolicy{}, ErrPolicyUnavailable
	}
	policy, err := currentFulfillmentPolicy(ctx, tx, source.schema, city, relation)
	if err != nil || tx.Commit() != nil {
		return CityFulfillmentPolicy{}, ErrPolicyUnavailable
	}
	return policy, nil
}

// The City lock serializes competing writes. The immutable version is also
// the operation receipt, so retries never need a second table or new key.
func (source *PostgresPolicySource) ApplyCityFulfillmentPolicy(ctx context.Context, actor, city, relation, operation string, expected int64, modes []string, reason string) (CityFulfillmentPolicy, bool, error) {
	normalized, reason, valid := admitFulfillmentChange(actor, city, relation, operation, expected, modes, reason)
	if !valid {
		return CityFulfillmentPolicy{}, false, ErrInvalidChange
	}
	tx, err := source.beginFulfillmentPolicy(ctx, true)
	if err != nil {
		return CityFulfillmentPolicy{}, false, err
	}
	defer tx.Rollback()

	var active bool
	if err := tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(source.schema)+".service_cities WHERE id=$1 FOR UPDATE", city).Scan(&active); err != nil || !active {
		return CityFulfillmentPolicy{}, false, ErrPolicyUnavailable
	}
	prior, err := scanFulfillmentPolicy(tx.QueryRowContext(ctx, `SELECT city_id,relation,version,allowed_modes,acting_actor_id,reason,recorded_at
		FROM `+pq.QuoteIdentifier(source.schema)+`.city_fulfillment_policy_versions WHERE city_id=$1 AND relation=$2 AND operation_id=$3`,
		city, relation, operation), city, relation)
	switch {
	case err == nil:
		if !matchesFulfillmentChange(prior, actor, city, relation, expected, normalized, reason) {
			return CityFulfillmentPolicy{}, false, ErrOperationConflict
		}
		if tx.Commit() != nil {
			return CityFulfillmentPolicy{}, false, ErrUnknownResult
		}
		return prior, true, nil
	case !errors.Is(err, sql.ErrNoRows):
		return CityFulfillmentPolicy{}, false, ErrPolicyUnavailable
	}

	current, err := currentFulfillmentPolicy(ctx, tx, source.schema, city, relation)
	if err != nil {
		return CityFulfillmentPolicy{}, false, ErrPolicyUnavailable
	}
	if current.Version != expected {
		return CityFulfillmentPolicy{}, false, ErrPolicyVersionConflict
	}
	policy, err := scanFulfillmentPolicy(tx.QueryRowContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(source.schema)+`.city_fulfillment_policy_versions
		(city_id,relation,version,operation_id,allowed_modes,acting_actor_id,reason)
		VALUES($1,$2,$3,$4,$5,$6,$7)
		RETURNING city_id,relation,version,allowed_modes,acting_actor_id,reason,recorded_at`,
		city, relation, expected+1, operation, pq.Array(normalized), actor, reason), city, relation)
	if err != nil {
		return CityFulfillmentPolicy{}, false, ErrPolicyUnavailable
	}
	if !matchesFulfillmentChange(policy, actor, city, relation, expected, normalized, reason) {
		return CityFulfillmentPolicy{}, false, ErrUnknownResult
	}
	if tx.Commit() != nil {
		return CityFulfillmentPolicy{}, false, ErrUnknownResult
	}
	return policy, false, nil
}

func cityFulfillmentPolicyHandler(identity IdentitySessions, owner cityFulfillmentPolicyOwner) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet && r.Method != http.MethodPatch {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		operation := "getCityFulfillmentPolicy"
		if r.Method == http.MethodPatch {
			operation = "replaceCityFulfillmentPolicy"
		}
		authority := policyAuthority{identity: identity, operation: operation, queryAllowed: r.URL.RawQuery == ""}
		actor, ok := authority.admit(w, r)
		if !ok {
			return
		}
		city, relation := r.PathValue("cityID"), r.PathValue("relation")
		if !validRegistrationRelation(relation) {
			writeFailure(w, ErrInvalidChange)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()

		if r.Method == http.MethodGet {
			if r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
				writeFailure(w, ErrInvalidChange)
				return
			}
			policy, err := owner.ReadCityFulfillmentPolicy(ctx, city, relation)
			if !authority.recheck(w, r.WithContext(ctx), actor) {
				return
			}
			if err != nil {
				writeFailure(w, err)
				return
			}
			if !validFulfillmentProjection(policy, city, relation) {
				writeFailure(w, ErrPolicyUnavailable)
				return
			}
			writeJSON(w, http.StatusOK, policy)
			return
		}

		var input struct {
			OperationID     string    `json:"operationId"`
			ExpectedVersion *int64    `json:"expectedVersion"`
			AllowedModes    *[]string `json:"allowedModes"`
			Reason          string    `json:"reason"`
		}
		if decodeUniqueJSON(w, r, 4096, &input) != nil || input.ExpectedVersion == nil || input.AllowedModes == nil {
			writeFailure(w, ErrInvalidChange)
			return
		}
		normalized, reason, valid := admitFulfillmentChange(actor, city, relation, input.OperationID, *input.ExpectedVersion, *input.AllowedModes, input.Reason)
		if !valid {
			writeFailure(w, ErrInvalidChange)
			return
		}
		if !authority.recheck(w, r.WithContext(ctx), actor) {
			return
		}
		policy, replay, err := owner.ApplyCityFulfillmentPolicy(ctx, actor, city, relation, input.OperationID, *input.ExpectedVersion, normalized, reason)
		if !authority.settle(w, r.WithContext(ctx), actor) {
			return
		}
		if err != nil {
			writeFailure(w, err)
			return
		}
		if !matchesFulfillmentChange(policy, actor, city, relation, *input.ExpectedVersion, normalized, reason) {
			writeFailure(w, ErrUnknownResult)
			return
		}
		writeJSON(w, http.StatusOK, struct {
			Policy CityFulfillmentPolicy `json:"policy"`
			Replay bool                  `json:"replay"`
		}{policy, replay})
	}
}

// IsolatedCheckoutPrincipal admits only the exact database/principal pairs
// used by the current development runtime and the two native checkout and
// orderability test stages. A role from one stage has no authority in another.
func IsolatedCheckoutPrincipal(database, role string) bool {
	return (database == DevelopmentDatabase && role == DevelopmentRuntimeRole) ||
		(database == RegressionDatabase && role == RegressionOwnerRole) ||
		(database == ownerschema.OrderabilityDatabase && role == ownerschema.OrderabilityOwnerRole)
}
