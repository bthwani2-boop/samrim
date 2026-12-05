package storeavailability

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"math"
	"net/http"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

var (
	ErrRegistrationReceiptNotFound = errors.New("REGISTRATION_RECEIPT_NOT_FOUND")
	ErrRegistrationInvalid         = errors.New("INVALID_STORE_REGISTRATION")
	ErrRegistrationClosed          = errors.New("STORE_REGISTRATION_CLOSED")
	ErrRegistrationPolicyChanged   = errors.New("STORE_REGISTRATION_POLICY_CHANGED")
)
var termsVersionRule = regexp.MustCompile(`^[a-z0-9._-]{3,80}$`)

// A Store is a DSH resource, never the Merchant's Identity account.
type MerchantRegistrationRequest struct {
	OperationID   string   `json:"operationId"`
	Name          string   `json:"name"`
	CityID        string   `json:"cityId"`
	VerticalID    string   `json:"verticalId"`
	Relation      string   `json:"relation"`
	Latitude      *float64 `json:"latitude"`
	Longitude     *float64 `json:"longitude"`
	PolicyVersion int64    `json:"policyVersion"`
	TermsVersion  string   `json:"termsVersion"`
	AcceptedTerms bool     `json:"acceptedTerms"`
}
type MerchantRegistrationChoice struct {
	CityID        string `json:"cityId"`
	Relation      string `json:"relation"`
	PolicyVersion int64  `json:"policyVersion"`
	TermsVersion  string `json:"termsVersion"`
	TermsText     string `json:"termsText"`
}
type MerchantRegistrationOptions struct {
	Choices   []MerchantRegistrationChoice `json:"choices"`
	Verticals []string                     `json:"verticals"`
}
type MerchantRegistrationResult struct {
	Store  MerchantStore `json:"store"`
	Replay bool          `json:"replay"`
}

type MerchantRegistrationReceipt struct {
	OperationID string        `json:"operationId"`
	Store       MerchantStore `json:"store"`
}

type MerchantStoreRegistrar struct {
	identity IdentitySessions
	grants   *PostgresStoreGrants
}

func NewMerchantStoreRegistrar(identity IdentitySessions, grants *PostgresStoreGrants) (*MerchantStoreRegistrar, error) {
	if identity == nil || grants == nil || grants.db == nil || !ownerschema.Valid(grants.schema) {
		return nil, ErrStoreOwnerUnavailable
	}
	return &MerchantStoreRegistrar{identity: identity, grants: grants}, nil
}
func (s *MerchantStoreRegistrar) actor(ctx context.Context, token string) (string, error) {
	if token == "" || strings.TrimSpace(token) != token {
		return "", ErrUnauthorized
	}
	a, err := s.identity.ResolveCurrentSession(ctx, token)
	if errors.Is(err, ErrIdentityUnavailable) {
		return "", ErrIdentityUnavailable
	}
	if err != nil {
		return "", ErrUnauthorized
	}
	if !identityaccess.ValidActorID(a.Subject) {
		return "", ErrUnauthorized
	}
	if a.Role != MerchantRole {
		return "", ErrForbidden
	}
	return a.Subject, nil
}

// Revalidate the exact authenticated actor before releasing owner data or a
// command decision. A failed Identity lookup is not proof of revocation.
func (s *MerchantStoreRegistrar) confirmMerchantActor(ctx context.Context, token, actor string) error {
	current, err := s.actor(ctx, token)
	if errors.Is(err, ErrIdentityUnavailable) {
		return ErrIdentityUnavailable
	}
	if err != nil || current != actor {
		return ErrUnauthorized
	}
	return nil
}

func validateMerchantRegistration(v MerchantRegistrationRequest) error {
	name := strings.TrimSpace(v.Name)
	if !operationIDRule.MatchString(v.OperationID) || len([]rune(name)) < 1 ||
		len([]rune(name)) > 120 || !utf8.ValidString(name) ||
		strings.ContainsFunc(v.Name, unicode.IsControl) ||
		!publicid.Valid(v.CityID) || !publicid.Valid(v.VerticalID) ||
		(v.Relation != "MARKETPLACE" && v.Relation != "DIRECT") ||
		v.Latitude == nil || v.Longitude == nil || math.IsNaN(*v.Latitude) || math.IsInf(*v.Latitude, 0) ||
		math.IsNaN(*v.Longitude) || math.IsInf(*v.Longitude, 0) ||
		*v.Latitude < -90 || *v.Latitude > 90 || *v.Longitude < -180 || *v.Longitude > 180 ||
		!validRegistrationRevision(v.PolicyVersion, true) || !termsVersionRule.MatchString(v.TermsVersion) || !v.AcceptedTerms {
		return ErrRegistrationInvalid
	}
	return nil
}

// Options are read from active DSH city/vertical registries and explicitly enabled
// versioned Store-admission policies. No client invents a city, fee or relation.
func (s *MerchantStoreRegistrar) Options(ctx context.Context, token string) (MerchantRegistrationOptions, error) {
	actor, err := s.actor(ctx, token)
	if err != nil {
		return MerchantRegistrationOptions{}, err
	}
	if s.grants == nil || s.grants.db == nil {
		return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
	}
	tx, err := s.grants.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	result := MerchantRegistrationOptions{Choices: []MerchantRegistrationChoice{}, Verticals: []string{}}
	rows, err := tx.QueryContext(ctx, `SELECT p.city_id,p.relation,p.version,p.terms_version,t.body FROM `+pq.QuoteIdentifier(s.grants.schema)+`.store_registration_policies p
        JOIN `+pq.QuoteIdentifier(s.grants.schema)+`.store_registration_terms t ON t.version=p.terms_version
        JOIN `+pq.QuoteIdentifier(s.grants.schema)+`.service_cities c ON c.id=p.city_id WHERE p.enabled AND c.active
        ORDER BY p.city_id,p.relation LIMIT 101`)
	if err != nil {
		return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
	}
	for rows.Next() {
		if len(result.Choices) >= 100 {
			rows.Close()
			return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
		}
		var choice MerchantRegistrationChoice
		if err = rows.Scan(&choice.CityID, &choice.Relation, &choice.PolicyVersion, &choice.TermsVersion, &choice.TermsText); err != nil {
			rows.Close()
			return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
		}
		if !validRegistrationRevision(choice.PolicyVersion, true) || !publicid.Valid(choice.CityID) || !validRegistrationRelation(choice.Relation) || !termsVersionRule.MatchString(choice.TermsVersion) || !utf8.ValidString(choice.TermsText) || strings.TrimSpace(choice.TermsText) == "" || utf8.RuneCountInString(choice.TermsText) > 4000 || strings.ContainsRune(choice.TermsText, 0) {
			rows.Close()
			return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
		}
		result.Choices = append(result.Choices, choice)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
	}
	rows, err = tx.QueryContext(ctx, `SELECT id FROM `+pq.QuoteIdentifier(s.grants.schema)+`.verticals WHERE active ORDER BY id LIMIT 101`)
	if err != nil {
		return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
	}
	for rows.Next() {
		if len(result.Verticals) >= 100 {
			rows.Close()
			return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
		}
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
		}
		if !publicid.Valid(id) {
			rows.Close()
			return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
		}
		result.Verticals = append(result.Verticals, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
	}
	// A city/relation policy is not actionable without an active vertical.
	// Keep the empty vertical list so clients can distinguish the cause.
	if len(result.Verticals) == 0 {
		result.Choices = []MerchantRegistrationChoice{}
	}
	if err = tx.Commit(); err != nil {
		return MerchantRegistrationOptions{}, ErrStoreOwnerUnavailable
	}
	if err := s.confirmMerchantActor(ctx, token, actor); err != nil {
		return MerchantRegistrationOptions{}, err
	}
	return result, nil
}

func (s *MerchantStoreRegistrar) readRegisteredStore(ctx context.Context, tx *sql.Tx, storeID, actorID string) (MerchantStore, error) {
	var store MerchantStore
	var owner string
	err := tx.QueryRowContext(ctx, `SELECT id,name,relation,published,owner_actor_id
        FROM `+pq.QuoteIdentifier(s.grants.schema)+`.stores WHERE id=$1 FOR SHARE`, storeID).Scan(&store.ID, &store.Name, &store.Relation, &store.Published, &owner)
	if err != nil {
		return MerchantStore{}, ErrStoreOwnerUnavailable
	}
	if owner != actorID {
		return MerchantStore{}, ErrForbidden
	}
	if store.ID != storeID || !store.valid() {
		return MerchantStore{}, ErrStoreOwnerUnavailable
	}
	return store, nil
}

// Register creates only an unpublished, nonorderable DSH Store. An actor-wide
// advisory transaction lock serializes its own create attempts, including
// retry after an unknown commit, without modifying Identity or WLT state.
func (s *MerchantStoreRegistrar) Register(ctx context.Context, token string, input MerchantRegistrationRequest) (MerchantRegistrationResult, error) {
	actorID, err := s.actor(ctx, token)
	if err != nil {
		return MerchantRegistrationResult{}, err
	}
	if err = validateMerchantRegistration(input); err != nil {
		return MerchantRegistrationResult{}, err
	}
	input.Name = strings.TrimSpace(input.Name)
	body, err := json.Marshal(input)
	if err != nil {
		return MerchantRegistrationResult{}, ErrRegistrationInvalid
	}
	sum := sha256.Sum256(body)
	fingerprint := hex.EncodeToString(sum[:])
	if s.grants == nil || s.grants.db == nil {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	tx, err := s.grants.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	result, decisionErr := s.registerInTransaction(ctx, tx, actorID, input, fingerprint)
	// Even a private business refusal must be scoped to the same current actor.
	// A failed confirmation before commit rolls back every provisional effect.
	if err := s.confirmMerchantActor(ctx, token, actorID); err != nil {
		return MerchantRegistrationResult{}, err
	}
	if decisionErr != nil {
		return MerchantRegistrationResult{}, decisionErr
	}
	if err := tx.Commit(); err != nil {
		return MerchantRegistrationResult{}, ErrUnknownResult
	}
	// A committed result cannot be recast as a refusal or leaked after authority loss.
	if err := s.confirmMerchantActor(ctx, token, actorID); err != nil {
		return MerchantRegistrationResult{}, ErrUnknownResult
	}
	return result, nil
}

func (s *MerchantStoreRegistrar) registerInTransaction(ctx context.Context, tx *sql.Tx, actorID string, input MerchantRegistrationRequest, fingerprint string) (MerchantRegistrationResult, error) {
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84925, hashtext($1))", actorID); err != nil {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	var previousHash, storeID string
	err := tx.QueryRowContext(ctx, `SELECT request_hash,store_id FROM `+pq.QuoteIdentifier(s.grants.schema)+`.store_registration_commands
        WHERE actor_id=$1 AND operation_id=$2`, actorID, input.OperationID).Scan(&previousHash, &storeID)
	if err == nil {
		if previousHash != fingerprint {
			return MerchantRegistrationResult{}, ErrOperationConflict
		}
		store, readErr := s.readRegisteredStore(ctx, tx, storeID, actorID)
		if readErr != nil {
			return MerchantRegistrationResult{}, readErr
		}
		return MerchantRegistrationResult{Store: store, Replay: true}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	var activeCity, activeVertical bool
	err = tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(s.grants.schema)+".service_cities WHERE id=$1 FOR SHARE", input.CityID).Scan(&activeCity)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationResult{}, ErrRegistrationInvalid
	}
	if err != nil {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	err = tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(s.grants.schema)+".verticals WHERE id=$1 FOR SHARE", input.VerticalID).Scan(&activeVertical)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationResult{}, ErrRegistrationInvalid
	}
	if err != nil {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	if !activeCity || !activeVertical {
		return MerchantRegistrationResult{}, ErrRegistrationClosed
	}
	var enabled bool
	var policyVersion int64
	var termsVersion string
	err = tx.QueryRowContext(ctx, `SELECT enabled,version,terms_version FROM `+pq.QuoteIdentifier(s.grants.schema)+`.store_registration_policies
        WHERE city_id=$1 AND relation=$2 FOR SHARE`, input.CityID, input.Relation).
		Scan(&enabled, &policyVersion, &termsVersion)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationResult{}, ErrRegistrationClosed
	}
	if err != nil {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	if !enabled {
		return MerchantRegistrationResult{}, ErrRegistrationClosed
	}
	if !validRegistrationRevision(policyVersion, true) {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	if policyVersion != input.PolicyVersion || termsVersion != input.TermsVersion {
		return MerchantRegistrationResult{}, ErrRegistrationPolicyChanged
	}
	var count int
	if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM "+pq.QuoteIdentifier(s.grants.schema)+".stores WHERE owner_actor_id=$1", actorID).Scan(&count); err != nil {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	if count >= 100 {
		return MerchantRegistrationResult{}, ErrRegistrationClosed
	}
	var random [16]byte
	if _, err = rand.Read(random[:]); err != nil {
		return MerchantRegistrationResult{}, ErrStoreOwnerUnavailable
	}
	storeID = "store-" + hex.EncodeToString(random[:])
	_, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(s.grants.schema)+`.stores
        (id,owner_actor_id,city_id,vertical_id,relation,name,published,latitude,longitude)
        VALUES($1,$2,$3,$4,$5,$6,false,$7,$8)`,
		storeID, actorID, input.CityID, input.VerticalID, input.Relation, input.Name, *input.Latitude, *input.Longitude)
	if err != nil {
		return MerchantRegistrationResult{}, ErrUnknownResult
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(s.grants.schema)+`.store_registration_commands
        (actor_id,operation_id,request_hash,store_id,policy_version,terms_version)
        VALUES($1,$2,$3,$4,$5,$6)`, actorID, input.OperationID, fingerprint, storeID, policyVersion, termsVersion)
	if err != nil {
		return MerchantRegistrationResult{}, ErrUnknownResult
	}
	return MerchantRegistrationResult{Store: MerchantStore{
		ID: storeID, Name: input.Name, Relation: input.Relation, Published: false,
	}, Replay: false}, nil
}

// Receipt is a read-only lookup of the committed command under the current
// Merchant and current Store ownership. Absence never proves a future or
// in-flight command cannot commit; it does not release an idempotency key.
func (s *MerchantStoreRegistrar) Receipt(ctx context.Context, token, operationID string) (MerchantRegistrationReceipt, error) {
	actorID, err := s.actor(ctx, token)
	if err != nil {
		return MerchantRegistrationReceipt{}, err
	}
	if !operationIDRule.MatchString(operationID) {
		return MerchantRegistrationReceipt{}, ErrRegistrationInvalid
	}
	if s.grants == nil || s.grants.db == nil {
		return MerchantRegistrationReceipt{}, ErrStoreOwnerUnavailable
	}
	result := MerchantRegistrationReceipt{OperationID: operationID}
	err = s.grants.db.QueryRowContext(ctx, `SELECT s.id,s.name,s.relation,s.published
		FROM `+pq.QuoteIdentifier(s.grants.schema)+`.store_registration_commands c JOIN `+pq.QuoteIdentifier(s.grants.schema)+`.stores s ON s.id=c.store_id
		WHERE c.actor_id=$1 AND c.operation_id=$2 AND s.owner_actor_id=$1`,
		actorID, operationID).Scan(&result.Store.ID, &result.Store.Name, &result.Store.Relation, &result.Store.Published)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationReceipt{}, ErrStoreOwnerUnavailable
	}
	absent := errors.Is(err, sql.ErrNoRows)
	if err := s.confirmMerchantActor(ctx, token, actorID); err != nil {
		return MerchantRegistrationReceipt{}, err
	}
	if absent {
		return MerchantRegistrationReceipt{}, ErrRegistrationReceiptNotFound
	}
	if !result.Store.valid() {
		return MerchantRegistrationReceipt{}, ErrStoreOwnerUnavailable
	}
	return result, nil
}

// This handler is mounted only by the already-isolated DSH Merchant writer.
func NewMerchantRegistrationHandler(service *MerchantStoreRegistrar) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/stores/registration-options", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.RawQuery != "" {
			writeRegistrationFailure(w, ErrRegistrationInvalid)
			return
		}
		bearer, ok := identityaccess.Bearer(r.Header)
		if !ok {
			writeRegistrationFailure(w, ErrUnauthorized)
			return
		}
		options, err := service.Options(r.Context(), bearer)
		if err != nil {
			writeRegistrationFailure(w, err)
			return
		}
		writeJSON(w, http.StatusOK, options)
	})
	mux.HandleFunc("GET /v1/store-registration-receipts/{operationID}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.RawQuery != "" {
			writeRegistrationFailure(w, ErrRegistrationInvalid)
			return
		}
		bearer, ok := identityaccess.Bearer(r.Header)
		if !ok {
			writeRegistrationFailure(w, ErrUnauthorized)
			return
		}
		receipt, err := service.Receipt(r.Context(), bearer, r.PathValue("operationID"))
		if err != nil {
			writeRegistrationFailure(w, err)
			return
		}
		writeJSON(w, http.StatusOK, receipt)
	})
	mux.HandleFunc("POST /v1/stores", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.RawQuery != "" || !browseraccess.NativeOrAdmitted(r) {
			writeRegistrationFailure(w, ErrForbidden)
			return
		}
		bearer, ok := identityaccess.Bearer(r.Header)
		if !ok {
			writeRegistrationFailure(w, ErrUnauthorized)
			return
		}
		var request MerchantRegistrationRequest
		if decodeUniqueJSON(w, r, 4096, &request) != nil {
			writeRegistrationFailure(w, ErrRegistrationInvalid)
			return
		}
		result, err := service.Register(r.Context(), bearer, request)
		if err != nil {
			writeRegistrationFailure(w, err)
			return
		}
		code := http.StatusCreated
		if result.Replay {
			code = http.StatusOK
		}
		writeJSON(w, code, result)
	})
	return mux
}
func writeRegistrationFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrRegistrationReceiptNotFound):
		writeJSON(w, http.StatusNotFound, struct {
			Code string `json:"code"`
		}{Code: "REGISTRATION_RECEIPT_NOT_FOUND"})
	case errors.Is(err, ErrRegistrationInvalid):
		writeJSON(w, 400, struct {
			Code string `json:"code"`
		}{Code: "INVALID_STORE_REGISTRATION"})
	case errors.Is(err, ErrRegistrationClosed):
		writeJSON(w, 403, struct {
			Code string `json:"code"`
		}{Code: "STORE_REGISTRATION_CLOSED"})
	case errors.Is(err, ErrRegistrationPolicyChanged):
		writeJSON(w, 409, struct {
			Code string `json:"code"`
		}{Code: "STORE_REGISTRATION_POLICY_CHANGED"})
	default:
		writeFailure(w, err)
	}
}
