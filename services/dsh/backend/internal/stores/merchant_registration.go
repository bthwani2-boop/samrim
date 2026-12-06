package stores

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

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

type Lifecycle struct {
	identity   identityaccess.Sessions
	repository *PostgresRepository
}

func NewLifecycle(identity identityaccess.Sessions, grants *PostgresRepository) (*Lifecycle, error) {
	if identity == nil || grants == nil || grants.db == nil || !ownerschema.Valid(grants.schema) {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	return &Lifecycle{identity: identity, repository: grants}, nil
}
func validateMerchantRegistration(v MerchantRegistrationRequest) error {
	name := strings.TrimSpace(v.Name)
	if !publicid.ValidOperation(v.OperationID) || len([]rune(name)) < 1 ||
		len([]rune(name)) > 120 || !utf8.ValidString(name) ||
		strings.ContainsFunc(v.Name, unicode.IsControl) ||
		!publicid.Valid(v.CityID) || !publicid.Valid(v.VerticalID) ||
		!storeaccess.ValidRelation(v.Relation) ||
		v.Latitude == nil || v.Longitude == nil || math.IsNaN(*v.Latitude) || math.IsInf(*v.Latitude, 0) ||
		math.IsNaN(*v.Longitude) || math.IsInf(*v.Longitude, 0) ||
		*v.Latitude < -90 || *v.Latitude > 90 || *v.Longitude < -180 || *v.Longitude > 180 ||
		!policies.ValidRegistrationRevision(v.PolicyVersion, true) || !policies.ValidTermsVersion(v.TermsVersion) || !v.AcceptedTerms {
		return storeaccess.ErrRegistrationInvalid
	}
	return nil
}

// Options are read from active DSH city/vertical registries and explicitly enabled
// versioned Store-admission policies. No client invents a city, fee or relation.
func (s *Lifecycle) Options(ctx context.Context, token string) (MerchantRegistrationOptions, error) {
	return s.options(ctx, storeaccess.NativeMerchantActor(s.identity, token))
}
func (s *Lifecycle) options(ctx context.Context, resolve storeaccess.MerchantActorResolver) (MerchantRegistrationOptions, error) {
	actor, err := resolve(ctx)
	if err != nil {
		return MerchantRegistrationOptions{}, err
	}
	if s.repository == nil || s.repository.db == nil {
		return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
	}
	tx, err := s.repository.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelRepeatableRead})
	if err != nil {
		return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	result := MerchantRegistrationOptions{Choices: []MerchantRegistrationChoice{}, Verticals: []string{}}
	rows, err := tx.QueryContext(ctx, `SELECT p.city_id,p.relation,p.version,p.terms_version,t.body FROM `+pq.QuoteIdentifier(s.repository.schema)+`.store_registration_policies p
        JOIN `+pq.QuoteIdentifier(s.repository.schema)+`.store_registration_terms t ON t.version=p.terms_version
        JOIN `+pq.QuoteIdentifier(s.repository.schema)+`.service_cities c ON c.id=p.city_id WHERE p.enabled AND c.active
        ORDER BY p.city_id,p.relation LIMIT 101`)
	if err != nil {
		return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
	}
	for rows.Next() {
		if len(result.Choices) >= 100 {
			rows.Close()
			return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
		}
		var choice MerchantRegistrationChoice
		if err = rows.Scan(&choice.CityID, &choice.Relation, &choice.PolicyVersion, &choice.TermsVersion, &choice.TermsText); err != nil {
			rows.Close()
			return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
		}
		if !policies.ValidRegistrationRevision(choice.PolicyVersion, true) || !publicid.Valid(choice.CityID) || !storeaccess.ValidRelation(choice.Relation) || !policies.ValidRegistrationTerms(choice.TermsVersion, choice.TermsText) {
			rows.Close()
			return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
		}
		result.Choices = append(result.Choices, choice)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
	}
	rows, err = tx.QueryContext(ctx, `SELECT id FROM `+pq.QuoteIdentifier(s.repository.schema)+`.verticals WHERE active ORDER BY id LIMIT 101`)
	if err != nil {
		return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
	}
	for rows.Next() {
		if len(result.Verticals) >= 100 {
			rows.Close()
			return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
		}
		var id string
		if err = rows.Scan(&id); err != nil {
			rows.Close()
			return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
		}
		if !publicid.Valid(id) {
			rows.Close()
			return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
		}
		result.Verticals = append(result.Verticals, id)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
	}
	// A city/relation policy is not actionable without an active vertical.
	// Keep the empty vertical list so clients can distinguish the cause.
	if len(result.Verticals) == 0 {
		result.Choices = []MerchantRegistrationChoice{}
	}
	if err = tx.Commit(); err != nil {
		return MerchantRegistrationOptions{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if err := resolve.Confirm(ctx, actor); err != nil {
		return MerchantRegistrationOptions{}, err
	}
	return result, nil
}

func (s *Lifecycle) readRegisteredStore(ctx context.Context, tx *sql.Tx, storeID, actorID string) (MerchantStore, error) {
	var store MerchantStore
	var owner string
	err := tx.QueryRowContext(ctx, `SELECT id,name,relation,published,owner_actor_id
        FROM `+pq.QuoteIdentifier(s.repository.schema)+`.stores WHERE id=$1 FOR SHARE`, storeID).Scan(&store.ID, &store.Name, &store.Relation, &store.Published, &owner)
	if err != nil {
		return MerchantStore{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if owner != actorID {
		return MerchantStore{}, identityaccess.ErrForbidden
	}
	if store.ID != storeID || !store.valid() {
		return MerchantStore{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return store, nil
}

// Register creates only an unpublished, nonorderable DSH Store. An actor-wide
// advisory transaction lock serializes its own create attempts, including
// retry after an unknown commit, without modifying Identity or WLT state.
func (s *Lifecycle) Register(ctx context.Context, token string, input MerchantRegistrationRequest) (MerchantRegistrationResult, error) {
	return s.register(ctx, storeaccess.NativeMerchantActor(s.identity, token), input)
}
func (s *Lifecycle) register(ctx context.Context, resolve storeaccess.MerchantActorResolver, input MerchantRegistrationRequest) (MerchantRegistrationResult, error) {
	actorID, err := resolve(ctx)
	if err != nil {
		return MerchantRegistrationResult{}, err
	}
	if err = validateMerchantRegistration(input); err != nil {
		return MerchantRegistrationResult{}, err
	}
	input.Name = strings.TrimSpace(input.Name)
	body, err := json.Marshal(input)
	if err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrRegistrationInvalid
	}
	sum := sha256.Sum256(body)
	fingerprint := hex.EncodeToString(sum[:])
	if s.repository == nil || s.repository.db == nil {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	tx, err := s.repository.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	result, decisionErr := s.registerInTransaction(ctx, tx, actorID, input, fingerprint)
	// Even a private business refusal must be scoped to the same current actor.
	// A failed confirmation before commit rolls back every provisional effect.
	if err := resolve.Confirm(ctx, actorID); err != nil {
		return MerchantRegistrationResult{}, err
	}
	if decisionErr != nil {
		return MerchantRegistrationResult{}, decisionErr
	}
	if err := tx.Commit(); err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrUnknownResult
	}
	// A committed result cannot be recast as a refusal or leaked after authority loss.
	if err := resolve.Confirm(ctx, actorID); err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrUnknownResult
	}
	return result, nil
}

func (s *Lifecycle) registerInTransaction(ctx context.Context, tx *sql.Tx, actorID string, input MerchantRegistrationRequest, fingerprint string) (MerchantRegistrationResult, error) {
	if _, err := tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84925, hashtext($1))", actorID); err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	var previousHash, storeID string
	err := tx.QueryRowContext(ctx, `SELECT request_hash,store_id FROM `+pq.QuoteIdentifier(s.repository.schema)+`.store_registration_commands
        WHERE actor_id=$1 AND operation_id=$2`, actorID, input.OperationID).Scan(&previousHash, &storeID)
	if err == nil {
		if previousHash != fingerprint {
			return MerchantRegistrationResult{}, storeaccess.ErrOperationConflict
		}
		store, readErr := s.readRegisteredStore(ctx, tx, storeID, actorID)
		if readErr != nil {
			return MerchantRegistrationResult{}, readErr
		}
		return MerchantRegistrationResult{Store: store, Replay: true}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	var activeCity, activeVertical bool
	err = tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(s.repository.schema)+".service_cities WHERE id=$1 FOR SHARE", input.CityID).Scan(&activeCity)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationResult{}, storeaccess.ErrRegistrationInvalid
	}
	if err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	err = tx.QueryRowContext(ctx, "SELECT active FROM "+pq.QuoteIdentifier(s.repository.schema)+".verticals WHERE id=$1 FOR SHARE", input.VerticalID).Scan(&activeVertical)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationResult{}, storeaccess.ErrRegistrationInvalid
	}
	if err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if !activeCity || !activeVertical {
		return MerchantRegistrationResult{}, storeaccess.ErrRegistrationClosed
	}
	var enabled bool
	var policyVersion int64
	var termsVersion, termsText string
	err = tx.QueryRowContext(ctx, `SELECT p.enabled,p.version,p.terms_version,t.body FROM `+pq.QuoteIdentifier(s.repository.schema)+`.store_registration_policies p
        JOIN `+pq.QuoteIdentifier(s.repository.schema)+`.store_registration_terms t ON t.version=p.terms_version
        WHERE p.city_id=$1 AND p.relation=$2 FOR SHARE OF p`, input.CityID, input.Relation).
		Scan(&enabled, &policyVersion, &termsVersion, &termsText)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationResult{}, storeaccess.ErrRegistrationClosed
	}
	if err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if !enabled {
		return MerchantRegistrationResult{}, storeaccess.ErrRegistrationClosed
	}
	if !policies.ValidRegistrationRevision(policyVersion, true) || !policies.ValidRegistrationTerms(termsVersion, termsText) {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if policyVersion != input.PolicyVersion || termsVersion != input.TermsVersion {
		return MerchantRegistrationResult{}, storeaccess.ErrRegistrationPolicyChanged
	}
	var count int
	if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM "+pq.QuoteIdentifier(s.repository.schema)+".stores WHERE owner_actor_id=$1", actorID).Scan(&count); err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if count >= 100 {
		return MerchantRegistrationResult{}, storeaccess.ErrRegistrationClosed
	}
	var random [16]byte
	if _, err = rand.Read(random[:]); err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	storeID = "store-" + hex.EncodeToString(random[:])
	_, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(s.repository.schema)+`.stores
        (id,owner_actor_id,city_id,vertical_id,relation,name,published,latitude,longitude)
        VALUES($1,$2,$3,$4,$5,$6,false,$7,$8)`,
		storeID, actorID, input.CityID, input.VerticalID, input.Relation, input.Name, *input.Latitude, *input.Longitude)
	if err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrUnknownResult
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(s.repository.schema)+`.store_registration_commands
        (actor_id,operation_id,request_hash,store_id,policy_version,terms_version)
        VALUES($1,$2,$3,$4,$5,$6)`, actorID, input.OperationID, fingerprint, storeID, policyVersion, termsVersion)
	if err != nil {
		return MerchantRegistrationResult{}, storeaccess.ErrUnknownResult
	}
	return MerchantRegistrationResult{Store: MerchantStore{
		ID: storeID, Name: input.Name, Relation: input.Relation, Published: false,
	}, Replay: false}, nil
}

// Receipt is a read-only lookup of the committed command under the current
// Merchant and current Store ownership. Absence never proves a future or
// in-flight command cannot commit; it does not release an idempotency key.
func (s *Lifecycle) Receipt(ctx context.Context, token, operationID string) (MerchantRegistrationReceipt, error) {
	return s.receipt(ctx, storeaccess.NativeMerchantActor(s.identity, token), operationID)
}
func (s *Lifecycle) receipt(ctx context.Context, resolve storeaccess.MerchantActorResolver, operationID string) (MerchantRegistrationReceipt, error) {
	actorID, err := resolve(ctx)
	if err != nil {
		return MerchantRegistrationReceipt{}, err
	}
	if !publicid.ValidOperation(operationID) {
		return MerchantRegistrationReceipt{}, storeaccess.ErrRegistrationInvalid
	}
	if s.repository == nil || s.repository.db == nil {
		return MerchantRegistrationReceipt{}, storeaccess.ErrStoreOwnerUnavailable
	}
	result := MerchantRegistrationReceipt{OperationID: operationID}
	err = s.repository.db.QueryRowContext(ctx, `SELECT s.id,s.name,s.relation,s.published
		FROM `+pq.QuoteIdentifier(s.repository.schema)+`.store_registration_commands c JOIN `+pq.QuoteIdentifier(s.repository.schema)+`.stores s ON s.id=c.store_id
		WHERE c.actor_id=$1 AND c.operation_id=$2 AND s.owner_actor_id=$1`,
		actorID, operationID).Scan(&result.Store.ID, &result.Store.Name, &result.Store.Relation, &result.Store.Published)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return MerchantRegistrationReceipt{}, storeaccess.ErrStoreOwnerUnavailable
	}
	absent := errors.Is(err, sql.ErrNoRows)
	if err := resolve.Confirm(ctx, actorID); err != nil {
		return MerchantRegistrationReceipt{}, err
	}
	if absent {
		return MerchantRegistrationReceipt{}, storeaccess.ErrRegistrationReceiptNotFound
	}
	if !result.Store.valid() {
		return MerchantRegistrationReceipt{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return result, nil
}

// This handler is mounted only by the already-isolated DSH Merchant writer.
func NewMerchantRegistrationHandler(service *Lifecycle) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/stores/registration-options", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" || !jsonwire.ReadEmpty(r) {
			storeaccess.WriteFailure(w, storeaccess.ErrRegistrationInvalid)
			return
		}
		resolve, err := storeaccess.RequestMerchantActor(service.identity, r, "getMerchantStoreRegistrationOptions")
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		options, err := service.options(r.Context(), resolve)
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, options)
	})
	mux.HandleFunc("GET /v1/store-registration-receipts/{operationID}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" || !jsonwire.ReadEmpty(r) {
			storeaccess.WriteFailure(w, storeaccess.ErrRegistrationInvalid)
			return
		}
		resolve, err := storeaccess.RequestMerchantActor(service.identity, r, "getMerchantStoreRegistrationReceipt")
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		receipt, err := service.receipt(r.Context(), resolve, r.PathValue("operationID"))
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, receipt)
	})
	mux.HandleFunc("POST /v1/stores", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" || !browseraccess.NativeOrAdmitted(r) {
			storeaccess.WriteFailure(w, identityaccess.ErrForbidden)
			return
		}
		resolve, err := storeaccess.RequestMerchantActor(service.identity, r, "registerMerchantStore")
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		var request MerchantRegistrationRequest
		if jsonwire.DecodeObject(w, r, 4096, &request) != nil {
			storeaccess.WriteFailure(w, storeaccess.ErrRegistrationInvalid)
			return
		}
		result, err := service.register(r.Context(), resolve, request)
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		code := http.StatusCreated
		if result.Replay {
			code = http.StatusOK
		}
		jsonwire.WriteJSON(w, code, result)
	})
	return mux
}
