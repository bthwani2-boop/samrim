package policies

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

// DSH is the single authority for the admission policy governing all Store
// creations, whether the Merchant is joining for the first or a later Store.
type StoreRegistrationPolicy struct {
	CityID         string     `json:"cityId"`
	Relation       string     `json:"relation"`
	Version        int64      `json:"version"`
	Enabled        bool       `json:"enabled"`
	TermsVersion   string     `json:"termsVersion,omitempty"`
	TermsText      string     `json:"termsText,omitempty"`
	ChangedByActor string     `json:"changedByActor,omitempty"`
	ChangeReason   string     `json:"changeReason,omitempty"`
	UpdatedAt      *time.Time `json:"updatedAt,omitempty"`
}
type StoreRegistrationPolicyChange struct {
	CityID          string `json:"-"`
	Relation        string `json:"-"`
	OperationID     string `json:"operationId"`
	ExpectedVersion int64  `json:"expectedVersion"`
	Enabled         bool   `json:"enabled"`
	TermsVersion    string `json:"termsVersion"`
	TermsText       string `json:"termsText"`
	Reason          string `json:"reason"`
}
type StoreRegistrationPolicyResult struct {
	Policy StoreRegistrationPolicy `json:"policy"`
	Replay bool                    `json:"replay"`
}

// Registration revisions are JSON numbers shared by the Go owner, SQL and
// JavaScript consumers. An enabled policy must retain one closing transition.

func ValidRegistrationRevision(version int64, enabled bool) bool {
	return jsonwire.ValidVersion(version) &&
		(!enabled || version < jsonwire.MaxExactInteger)
}

// ValidRegistrationTerms is the one terms evidence contract used by policy
// commands, Operator projections and Merchant admission.
func ValidRegistrationTerms(version, text string) bool {
	return ValidTermsVersion(version) && utf8.ValidString(text) &&
		strings.TrimSpace(text) != "" && utf8.RuneCountInString(text) <= 4000 &&
		!strings.ContainsRune(text, 0)
}

func validRegistrationRecord(version int64, enabled bool, termsVersion, actor, reason string, updated time.Time, historical bool) bool {
	_, reasonValid := policyReason(reason, true)
	if !ValidRegistrationRevision(version, enabled) || !ValidTermsVersion(termsVersion) ||
		!identityaccess.ValidActorID(actor) || updated.IsZero() || updated.Year() < 1 ||
		(reason == "" && historical) || (reason != "" && !reasonValid) ||
		(historical && strings.TrimSpace(reason) != reason) {
		return false
	}
	_, err := updated.MarshalJSON()
	return err == nil
}

func validRegistrationPolicyProjection(p StoreRegistrationPolicy, city, relation string) bool {
	if !publicid.Valid(city) || !storeaccess.ValidRelation(relation) || p.CityID != city || p.Relation != relation {
		return false
	}
	if p.Version == 0 {
		return !p.Enabled && p.TermsVersion == "" && p.TermsText == "" &&
			p.ChangedByActor == "" && p.ChangeReason == "" && p.UpdatedAt == nil
	}
	return p.UpdatedAt != nil && ValidRegistrationTerms(p.TermsVersion, p.TermsText) &&
		validRegistrationRecord(p.Version, p.Enabled, p.TermsVersion, p.ChangedByActor, p.ChangeReason, *p.UpdatedAt, false)
}

func validStoreRegistrationPolicyChange(change StoreRegistrationPolicyChange) bool {
	_, reasonValid := policyReason(change.Reason, true)
	return publicid.Valid(change.CityID) && storeaccess.ValidRelation(change.Relation) &&
		publicid.ValidOperation(change.OperationID) && jsonwire.ValidExpectedCounter(change.ExpectedVersion) &&
		ValidRegistrationRevision(change.ExpectedVersion+1, change.Enabled) &&
		ValidRegistrationTerms(change.TermsVersion, change.TermsText) && reasonValid
}

func matchesRegistrationPolicyChange(policy StoreRegistrationPolicy, actor string, change StoreRegistrationPolicyChange) bool {
	return validStoreRegistrationPolicyChange(change) &&
		validRegistrationPolicyProjection(policy, change.CityID, change.Relation) &&
		policy.ChangedByActor == actor && policy.Version == change.ExpectedVersion+1 &&
		policy.Enabled == change.Enabled && policy.TermsVersion == change.TermsVersion &&
		policy.TermsText == strings.TrimSpace(change.TermsText) &&
		policy.ChangeReason == strings.TrimSpace(change.Reason)
}

// Registration policy reads and writes bind the DSH namespace once, on the
// same transaction that owns the statement. A missing or contaminated owner
// cannot be interpreted as a valid empty policy or history.
func (s *PostgresPolicySource) beginRegistrationPolicy(ctx context.Context, write bool) (*sql.Tx, error) {
	if s == nil || s.db == nil {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted, ReadOnly: !write})
	if err != nil {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	if err = ownerschema.BindTransaction(ctx, tx, s.schema); err != nil {
		_ = tx.Rollback()
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	return tx, nil
}

func (s *PostgresPolicySource) ReadRegistrationPolicy(
	ctx context.Context, cityID, relation string,
) (StoreRegistrationPolicy, error) {
	if !publicid.Valid(cityID) || !storeaccess.ValidRelation(relation) {
		return StoreRegistrationPolicy{}, storeaccess.ErrRegistrationInvalid
	}
	tx, err := s.beginRegistrationPolicy(ctx, false)
	if err != nil {
		return StoreRegistrationPolicy{}, err
	}
	defer tx.Rollback()
	policy := StoreRegistrationPolicy{CityID: cityID, Relation: relation}
	var changedAt time.Time
	err = tx.QueryRowContext(ctx, `SELECT p.version,p.enabled,p.terms_version,t.body,
            p.changed_by_actor,p.change_reason,p.updated_at
        FROM store_registration_policies p
        JOIN store_registration_terms t ON t.version=p.terms_version
        WHERE p.city_id=$1 AND p.relation=$2`, cityID, relation).
		Scan(&policy.Version, &policy.Enabled, &policy.TermsVersion, &policy.TermsText,
			&policy.ChangedByActor, &policy.ChangeReason, &changedAt)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return StoreRegistrationPolicy{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if err == nil {
		changedAt = changedAt.UTC()
		policy.UpdatedAt = &changedAt
	}
	if !validRegistrationPolicyProjection(policy, cityID, relation) {
		return StoreRegistrationPolicy{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if err := tx.Commit(); err != nil {
		return StoreRegistrationPolicy{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return policy, nil
}

// ApplyRegistrationPolicy keeps one versioned DSH admission truth and an
// immutable operation result. The same SQL transaction gates new Merchant
// Store creation via the policy row lock taken in Register.
func (s *PostgresPolicySource) ApplyRegistrationPolicy(
	ctx context.Context, actorID string, change StoreRegistrationPolicyChange,
) (StoreRegistrationPolicyResult, error) {
	if !identityaccess.ValidActorID(actorID) || !validStoreRegistrationPolicyChange(change) {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrRegistrationInvalid
	}
	tx, err := s.beginRegistrationPolicy(ctx, true)
	if err != nil {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	result, err := applyRegistrationPolicyTx(ctx, tx, actorID, change)
	if err != nil {
		return StoreRegistrationPolicyResult{}, err
	}
	if err = tx.Commit(); err != nil {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrUnknownResult
	}
	return result, nil
}

// The owner transaction primitive is shared by normal Operator decisions and
// the explicitly authorized fresh-only synthetic bootstrap. Callers bind the DSH namespace before invoking it.
func applyRegistrationPolicyTx(ctx context.Context, tx *sql.Tx, actorID string, change StoreRegistrationPolicyChange) (StoreRegistrationPolicyResult, error) {
	if !identityaccess.ValidActorID(actorID) || !validStoreRegistrationPolicyChange(change) {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrRegistrationInvalid
	}
	change.Reason = strings.TrimSpace(change.Reason)
	change.TermsText = strings.TrimSpace(change.TermsText)
	// City and relation are URL-bound, not JSON request fields. They must still
	// participate in the idempotency fingerprint to prevent cross-Store-policy replay.
	encoded, err := json.Marshal(struct {
		CityID   string                        `json:"cityId"`
		Relation string                        `json:"relation"`
		Change   StoreRegistrationPolicyChange `json:"change"`
	}{CityID: change.CityID, Relation: change.Relation, Change: change})
	if err != nil {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrRegistrationInvalid
	}
	digest := sha256.Sum256(encoded)
	fingerprint := hex.EncodeToString(digest[:])
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84926,hashtext($1))",
		change.CityID+":"+change.Relation); err != nil {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	var savedHash string
	policy := StoreRegistrationPolicy{}
	var timestamp time.Time
	err = tx.QueryRowContext(ctx, `SELECT c.request_hash,c.city_id,c.relation,c.result_version,c.enabled,
        c.terms_version,t.body,c.actor_id,c.change_reason,c.applied_at
        FROM store_registration_policy_commands c
        JOIN store_registration_terms t ON t.version=c.terms_version
        WHERE c.actor_id=$1 AND c.operation_id=$2`, actorID, change.OperationID).
		Scan(&savedHash, &policy.CityID, &policy.Relation, &policy.Version, &policy.Enabled,
			&policy.TermsVersion, &policy.TermsText, &policy.ChangedByActor, &policy.ChangeReason, &timestamp)
	if err == nil {
		if savedHash != fingerprint {
			return StoreRegistrationPolicyResult{}, storeaccess.ErrOperationConflict
		}
		timestamp = timestamp.UTC()
		policy.UpdatedAt = &timestamp
		if !matchesRegistrationPolicyChange(policy, actorID, change) {
			return StoreRegistrationPolicyResult{}, storeaccess.ErrUnknownResult
		}
		return StoreRegistrationPolicyResult{Policy: policy, Replay: true}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	var active bool
	err = tx.QueryRowContext(ctx, "SELECT active FROM service_cities WHERE id=$1 FOR SHARE", change.CityID).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrRegistrationInvalid
	}
	if err != nil {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if !active {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrRegistrationClosed
	}
	var currentVersion int64
	err = tx.QueryRowContext(ctx, `SELECT version FROM store_registration_policies
        WHERE city_id=$1 AND relation=$2 FOR UPDATE`, change.CityID, change.Relation).Scan(&currentVersion)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if currentVersion != change.ExpectedVersion {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrPolicyVersionConflict
	}
	var recordedText string
	err = tx.QueryRowContext(ctx, "SELECT body FROM store_registration_terms WHERE version=$1 FOR SHARE",
		change.TermsVersion).Scan(&recordedText)
	if errors.Is(err, sql.ErrNoRows) {
		_, err = tx.ExecContext(ctx, `INSERT INTO store_registration_terms(version,body)
            VALUES($1,$2) ON CONFLICT (version) DO NOTHING`, change.TermsVersion, change.TermsText)
		if err != nil {
			return StoreRegistrationPolicyResult{}, storeaccess.ErrUnknownResult
		}
		err = tx.QueryRowContext(ctx, "SELECT body FROM store_registration_terms WHERE version=$1",
			change.TermsVersion).Scan(&recordedText)
	}
	if err != nil {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if recordedText != change.TermsText {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrRegistrationPolicyChanged
	}
	resultVersion := currentVersion + 1
	if currentVersion == 0 {
		_, err = tx.ExecContext(ctx, `INSERT INTO store_registration_policies
            (city_id,relation,version,enabled,terms_version,changed_by_actor,change_reason)
            VALUES($1,$2,$3,$4,$5,$6,$7)`,
			change.CityID, change.Relation, resultVersion, change.Enabled, change.TermsVersion, actorID, change.Reason)
	} else {
		_, err = tx.ExecContext(ctx, `UPDATE store_registration_policies SET version=$3,enabled=$4,
            terms_version=$5,changed_by_actor=$6,change_reason=$7,updated_at=now()
            WHERE city_id=$1 AND relation=$2`,
			change.CityID, change.Relation, resultVersion, change.Enabled, change.TermsVersion, actorID, change.Reason)
	}
	if err != nil {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrUnknownResult
	}
	var appliedAt time.Time
	err = tx.QueryRowContext(ctx, `INSERT INTO store_registration_policy_commands
        (actor_id,operation_id,request_hash,city_id,relation,result_version,enabled,terms_version,change_reason)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING applied_at`,
		actorID, change.OperationID, fingerprint, change.CityID, change.Relation, resultVersion,
		change.Enabled, change.TermsVersion, change.Reason).Scan(&appliedAt)
	if err != nil {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrUnknownResult
	}
	appliedAt = appliedAt.UTC()
	policy = StoreRegistrationPolicy{
		CityID: change.CityID, Relation: change.Relation, Version: resultVersion,
		Enabled: change.Enabled, TermsVersion: change.TermsVersion, TermsText: change.TermsText,
		ChangedByActor: actorID, ChangeReason: change.Reason, UpdatedAt: &appliedAt,
	}
	if !matchesRegistrationPolicyChange(policy, actorID, change) {
		return StoreRegistrationPolicyResult{}, storeaccess.ErrUnknownResult
	}
	return StoreRegistrationPolicyResult{Policy: policy}, nil
}

func MountStoreRegistrationPolicyRoutes(mux *http.ServeMux, identity identityaccess.Sessions, s *PostgresPolicySource) (http.Handler, error) {
	if mux == nil || identity == nil || s == nil {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	const path = "/v1/operators/cities/{cityID}/store-registration-policy/{relation}"
	mux.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET, PATCH")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !storeaccess.ValidRelation(r.PathValue("relation")) {
			storeaccess.WriteFailure(w, storeaccess.ErrRegistrationInvalid)
			return
		}
		authority := policyAuthority{identity: identity, operation: "getOperatorStoreRegistrationPolicy", queryAllowed: r.URL.RawQuery == ""}
		actor, ok := authority.admit(w, r)
		if !ok {
			return
		}
		policy, err := s.ReadRegistrationPolicy(r.Context(), r.PathValue("cityID"), r.PathValue("relation"))
		if !authority.recheck(w, r, actor) {
			return
		}
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, policy)
	})
	mux.HandleFunc("PATCH "+path, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !storeaccess.ValidRelation(r.PathValue("relation")) {
			storeaccess.WriteFailure(w, storeaccess.ErrRegistrationInvalid)
			return
		}
		authority := policyAuthority{identity: identity, operation: "changeOperatorStoreRegistrationPolicy", queryAllowed: r.URL.RawQuery == ""}
		actor, ok := authority.admit(w, r)
		if !ok {
			return
		}
		if !browseraccess.NativeOrAdmitted(r) {
			storeaccess.WriteFailure(w, identityaccess.ErrForbidden)
			return
		}
		// Match the bounded Web adapter; 4,000 UTF-8 terms characters may exceed 8 KiB.
		var wire struct {
			OperationID     string `json:"operationId"`
			ExpectedVersion *int64 `json:"expectedVersion"`
			Enabled         *bool  `json:"enabled"`
			TermsVersion    string `json:"termsVersion"`
			TermsText       string `json:"termsText"`
			Reason          string `json:"reason"`
		}
		if jsonwire.DecodeObject(w, r, 24576, &wire) != nil || wire.ExpectedVersion == nil || wire.Enabled == nil {
			storeaccess.WriteFailure(w, storeaccess.ErrRegistrationInvalid)
			return
		}
		input := StoreRegistrationPolicyChange{CityID: r.PathValue("cityID"), Relation: r.PathValue("relation"), OperationID: wire.OperationID, ExpectedVersion: *wire.ExpectedVersion, Enabled: *wire.Enabled, TermsVersion: wire.TermsVersion, TermsText: wire.TermsText, Reason: wire.Reason}
		if !validStoreRegistrationPolicyChange(input) {
			storeaccess.WriteFailure(w, storeaccess.ErrRegistrationInvalid)
			return
		}
		// No new command enters the owner under an expired or changed grant.
		// Once dispatched, preserve the immutable receipt and replay semantics.
		if !authority.recheck(w, r, actor) {
			return
		}
		result, err := s.ApplyRegistrationPolicy(r.Context(), actor, input)
		if !authority.settle(w, r, actor) {
			return
		}
		if err != nil {

			storeaccess.WriteFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, result)
	})
	mux.HandleFunc("GET "+path+"/history", storeRegistrationPolicyHistoryHandler(identity, s))
	return mux, nil
}

var termsVersionRule = regexp.MustCompile(`^[a-z0-9._-]{3,80}$`)

func ValidTermsVersion(value string) bool { return termsVersionRule.MatchString(value) }
