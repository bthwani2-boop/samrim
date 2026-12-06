package stores

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

var (
	ErrInvalidStoreProfile         = errors.New("INVALID_STORE_PROFILE")
	ErrStoreProfileVersionConflict = errors.New("STORE_PROFILE_VERSION_CONFLICT")
	ErrStoreProfilePublished       = errors.New("STORE_PROFILE_PUBLISHED")
)

// Store profile is an owned draft projection, not publication or location authority.
type MerchantStoreProfile struct {
	StoreID     string `json:"storeId"`
	ActorID     string `json:"actorId"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Published   bool   `json:"published"`
	Version     int64  `json:"version"`
}
type MerchantStoreProfileChange struct {
	OperationID     string `json:"operationId"`
	ExpectedVersion int64  `json:"expectedVersion"`
	Name            string `json:"name"`
	Description     string `json:"description"`
}
type MerchantStoreProfileResult struct {
	Profile MerchantStoreProfile `json:"profile"`
	Replay  bool                 `json:"replay"`
}

func validProfileText(s string, min, max int) bool {
	length := utf8.RuneCountInString(s)
	return utf8.ValidString(s) && s == strings.TrimSpace(s) && length >= min && length <= max && !strings.ContainsFunc(s, unicode.IsControl)
}
func (p MerchantStoreProfile) valid() bool {
	return p.Version >= 1 && p.Version <= 9007199254740991 && validProfileText(p.Name, 1, 120) && validProfileText(p.Description, 0, 1000)
}

func validateProfileChange(c MerchantStoreProfileChange) bool {
	return publicid.ValidOperation(c.OperationID) && c.ExpectedVersion >= 1 && c.ExpectedVersion < 9007199254740991 && validProfileText(c.Name, 1, 120) && validProfileText(c.Description, 0, 1000)
}

func (s *Lifecycle) readProfile(ctx context.Context, queryRow func(context.Context, string, ...any) *sql.Row, actor, storeID string, lock bool) (MerchantStoreProfile, error) {
	p := MerchantStoreProfile{StoreID: storeID, ActorID: actor}
	query := `SELECT name,description,published,profile_version FROM ` + pq.QuoteIdentifier(s.repository.schema) + `.stores WHERE id=$1 AND owner_actor_id=$2`
	if lock {
		query += " FOR UPDATE"
	}
	err := queryRow(ctx, query, storeID, actor).Scan(&p.Name, &p.Description, &p.Published, &p.Version)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantStoreProfile{}, identityaccess.ErrForbidden
	}
	if err != nil || !p.valid() {
		return MerchantStoreProfile{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return p, nil
}

func (s *Lifecycle) readStoreProfile(ctx context.Context, resolve storeaccess.MerchantActorResolver, storeID string) (MerchantStoreProfile, error) {
	actor, err := resolve(ctx)
	if err != nil {
		return MerchantStoreProfile{}, err
	}
	if !publicid.Valid(storeID) {
		return MerchantStoreProfile{}, ErrInvalidStoreProfile
	}
	if s.repository == nil || s.repository.db == nil {
		return MerchantStoreProfile{}, storeaccess.ErrStoreOwnerUnavailable
	}
	profile, decisionErr := s.readProfile(ctx, s.repository.db.QueryRowContext, actor, storeID, false)
	if err := resolve.Confirm(ctx, actor); err != nil {
		return MerchantStoreProfile{}, err
	}
	return profile, decisionErr
}

func (s *Lifecycle) changeStoreProfile(ctx context.Context, resolve storeaccess.MerchantActorResolver, storeID string, change MerchantStoreProfileChange) (MerchantStoreProfileResult, error) {
	actor, err := resolve(ctx)
	if err != nil {
		return MerchantStoreProfileResult{}, err
	}
	if !publicid.Valid(storeID) || !validateProfileChange(change) {
		return MerchantStoreProfileResult{}, ErrInvalidStoreProfile
	}
	if s.repository == nil || s.repository.db == nil {
		return MerchantStoreProfileResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	tx, err := s.repository.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return MerchantStoreProfileResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()

	// Serialize the actor-scoped operation key and the owned Store row before
	// deciding replay versus a fresh draft-only mutation.
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84933,hashtext($1))", actor); err != nil {
		return MerchantStoreProfileResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	result, decisionErr := s.changeProfileInTransaction(ctx, tx, actor, storeID, change)
	if err := resolve.Confirm(ctx, actor); err != nil {
		return MerchantStoreProfileResult{}, err
	}
	if decisionErr != nil {
		return MerchantStoreProfileResult{}, decisionErr
	}
	if err := tx.Commit(); err != nil {
		return MerchantStoreProfileResult{}, storeaccess.ErrUnknownResult
	}
	if err := resolve.Confirm(ctx, actor); err != nil {
		return MerchantStoreProfileResult{}, storeaccess.ErrUnknownResult
	}
	return result, nil
}

func (s *Lifecycle) changeProfileInTransaction(ctx context.Context, tx *sql.Tx, actor, storeID string, change MerchantStoreProfileChange) (MerchantStoreProfileResult, error) {
	p, err := s.readProfile(ctx, tx.QueryRowContext, actor, storeID, true)
	if err != nil {
		return MerchantStoreProfileResult{}, err
	}
	schema := pq.QuoteIdentifier(s.repository.schema)
	var priorStore, priorName, priorDescription string
	var priorExpected, priorVersion int64
	err = tx.QueryRowContext(ctx, `SELECT store_id,expected_version,result_version,result_name,result_description FROM `+schema+`.store_profile_commands WHERE actor_id=$1 AND operation_id=$2`, actor, change.OperationID).Scan(&priorStore, &priorExpected, &priorVersion, &priorName, &priorDescription)
	replay := err == nil
	if replay && (priorExpected < 1 || priorExpected >= 9007199254740991 || priorVersion != priorExpected+1 || !validProfileText(priorName, 1, 120) || !validProfileText(priorDescription, 0, 1000) || (priorStore == storeID && priorVersion > p.Version)) {
		return MerchantStoreProfileResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	switch {
	case replay:
		if priorStore != storeID || priorExpected != change.ExpectedVersion || priorName != change.Name || priorDescription != change.Description {
			return MerchantStoreProfileResult{}, storeaccess.ErrOperationConflict
		}
		// Commands were committed only for unpublished Stores. A receipt
		// describes the original mutation, never current publication state.
		p = MerchantStoreProfile{StoreID: storeID, ActorID: actor, Name: priorName, Description: priorDescription, Version: priorVersion}
	case !errors.Is(err, sql.ErrNoRows):
		return MerchantStoreProfileResult{}, storeaccess.ErrStoreOwnerUnavailable
	default:
		// Publication denies a fresh write, but is not a terminal command
		// receipt: a future withdrawal may reopen profile editing.
		if p.Published || p.Version != change.ExpectedVersion {
			if p.Published {
				return MerchantStoreProfileResult{}, ErrStoreProfilePublished
			}
			return MerchantStoreProfileResult{}, ErrStoreProfileVersionConflict
		}
		result, updateErr := tx.ExecContext(ctx, `UPDATE `+schema+`.stores SET name=$1,description=$2,profile_version=profile_version+1,updated_at=now() WHERE id=$3 AND owner_actor_id=$4 AND NOT published AND profile_version=$5`, change.Name, change.Description, storeID, actor, p.Version)
		if updateErr != nil {
			return MerchantStoreProfileResult{}, storeaccess.ErrStoreOwnerUnavailable
		}
		n, countErr := result.RowsAffected()
		if countErr != nil {
			return MerchantStoreProfileResult{}, storeaccess.ErrStoreOwnerUnavailable
		}
		if n != 1 {
			return MerchantStoreProfileResult{}, ErrStoreProfileVersionConflict
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO `+schema+`.store_profile_commands(actor_id,operation_id,store_id,expected_version,result_version,old_name,old_description,result_name,result_description) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, actor, change.OperationID, storeID, p.Version, p.Version+1, p.Name, p.Description, change.Name, change.Description); err != nil {
			return MerchantStoreProfileResult{}, storeaccess.ErrStoreOwnerUnavailable
		}
		p.Name, p.Description, p.Version = change.Name, change.Description, p.Version+1
	}
	return MerchantStoreProfileResult{Profile: p, Replay: replay}, nil
}

func NewMerchantStoreProfileHandler(service *Lifecycle) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/stores/{storeID}/profile", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		// ServeMux's GET pattern also matches HEAD. Only the explicitly
		// contracted PATCH method may reach the profile command owner.
		switch r.Method {
		case http.MethodGet, http.MethodPatch:
		default:
			w.Header().Set("Allow", "GET, PATCH")
			jsonwire.WriteJSON(w, http.StatusMethodNotAllowed, map[string]string{"code": "METHOD_NOT_ALLOWED"})
			return
		}

		storeID := r.PathValue("storeID")
		if !publicid.Valid(storeID) || r.URL.RawQuery != "" || r.URL.ForceQuery || !browseraccess.NativeOrAdmitted(r) ||
			(r.Method == http.MethodGet && (r.ContentLength != 0 || len(r.TransferEncoding) != 0)) {
			jsonwire.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "INVALID_STORE_PROFILE"})
			return
		}
		operation := "getMerchantStoreProfile"
		if r.Method == http.MethodPatch {
			operation = "changeMerchantStoreProfile"
		}
		resolve, err := storeaccess.RequestMerchantActor(service.identity, r, operation)
		if err != nil {
			writeFailure(w, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()

		switch r.Method {
		case http.MethodGet:
			profile, err := service.readStoreProfile(ctx, resolve, storeID)
			if err != nil {
				writeFailure(w, err)
				return
			}
			jsonwire.WriteJSON(w, http.StatusOK, profile)
		case http.MethodPatch:
			var input struct {
				OperationID     *string `json:"operationId"`
				ExpectedVersion *int64  `json:"expectedVersion"`
				Name            *string `json:"name"`
				Description     *string `json:"description"`
			}
			if jsonwire.DecodeObject(w, r, 16*1024, &input) != nil || input.OperationID == nil || input.ExpectedVersion == nil || input.Name == nil || input.Description == nil {
				jsonwire.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "INVALID_STORE_PROFILE"})
				return
			}
			change := MerchantStoreProfileChange{OperationID: *input.OperationID, ExpectedVersion: *input.ExpectedVersion, Name: *input.Name, Description: *input.Description}
			if !validateProfileChange(change) {
				jsonwire.WriteJSON(w, http.StatusBadRequest, map[string]string{"code": "INVALID_STORE_PROFILE"})
				return
			}
			result, err := service.changeStoreProfile(ctx, resolve, storeID, change)
			switch {
			case errors.Is(err, ErrStoreProfilePublished):
				jsonwire.WriteJSON(w, http.StatusForbidden, map[string]string{"code": ErrStoreProfilePublished.Error()})
			case errors.Is(err, ErrStoreProfileVersionConflict):
				jsonwire.WriteJSON(w, http.StatusConflict, map[string]string{"code": ErrStoreProfileVersionConflict.Error()})
			case err != nil:
				writeFailure(w, err)
			default:
				jsonwire.WriteJSON(w, http.StatusOK, result)
			}
		}
	})
	return mux
}
