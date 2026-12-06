package storeavailability

import (
	"bytes"
	"context"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"net/http"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

// NewHandler exposes owner-guarded availability reads and updates.
// Mount it only after the canonical Store schema, current Identity verifier,
// Store-grant checks and DSH operational policy source are actually wired.
func NewHandler(service *Service) (http.Handler, error) {
	if service == nil {
		return nil, ErrUnauthorized
	}
	mux := http.NewServeMux()
	reader, _ := service.grants.(MerchantStoreLister)
	mux.Handle("GET /v1/stores/mine", NewMerchantStandingHandler(service.identity, reader))
	mux.HandleFunc("GET /v1/stores/{storeID}/availability", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
			writeFailure(w, ErrForbidden)
			return
		}
		if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" || !jsonwire.ReadEmpty(r) {
			writeFailure(w, ErrInvalidChange)
			return
		}
		credential, ok := availabilityRequestCredential(r, "getStoreOperationalAvailability")
		if !ok {
			writeFailure(w, ErrUnauthorized)
			return
		}
		snapshot, err := service.readForActor(r.Context(), credential, r.PathValue("storeID"))
		if err != nil {
			writeFailure(w, err)
			return
		}
		writeJSON(w, http.StatusOK, snapshot)
	})
	mux.HandleFunc("PATCH /v1/stores/{storeID}/availability", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
			writeFailure(w, ErrForbidden)
			return
		}
		if r.Method != http.MethodPatch || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" {
			writeFailure(w, ErrInvalidChange)
			return
		}
		credential, ok := availabilityRequestCredential(r, "updateStoreOperationalAvailability")
		if !ok {
			writeFailure(w, ErrUnauthorized)
			return
		}
		// Even if the caller is authenticated, prevent oversized/unknown input.
		var input struct {
			OperationID     string `json:"operationId"`
			ExpectedVersion *int64 `json:"expectedVersion"`
			Weekly          *[]struct {
				Weekday *time.Weekday `json:"weekday"`
				Opens   *int          `json:"opens"`
				Closes  *int          `json:"closes"`
			} `json:"weekly"`
			PausedUntil        *string `json:"pausedUntil"`
			PreparationMinutes *int    `json:"preparationMinutes"`
			Reason             string  `json:"reason"`
		}
		if decodeUniqueJSON(w, r, 16*1024, &input) != nil {
			writeFailure(w, ErrInvalidChange)
			return
		}
		if input.ExpectedVersion == nil || input.Weekly == nil || input.PreparationMinutes == nil {
			writeFailure(w, ErrInvalidChange)
			return
		}
		weekly := make([]WeeklyWindow, 0, len(*input.Weekly))
		for _, slot := range *input.Weekly {
			if slot.Weekday == nil || slot.Opens == nil || slot.Closes == nil {
				writeFailure(w, ErrInvalidChange)
				return
			}
			weekly = append(weekly, WeeklyWindow{Weekday: *slot.Weekday, Opens: *slot.Opens, Closes: *slot.Closes})
		}
		var pausedUntil *time.Time
		precisionLost := false
		if input.PausedUntil != nil {
			raw := *input.PausedUntil
			parsed, err := time.Parse(time.RFC3339Nano, raw)
			if err != nil {
				writeFailure(w, ErrInvalidChange)
				return
			}
			pausedUntil = &parsed
			precisionLost = !pauseWireFitsStorage(raw)
		}
		snapshot, replay, err := service.change(r.Context(), credential, Change{
			StoreID: r.PathValue("storeID"), OperationID: input.OperationID,
			ExpectedVersion: *input.ExpectedVersion,
			Weekly:          weekly, PausedUntil: pausedUntil, pausePrecisionLost: precisionLost,
			PreparationMinutes: *input.PreparationMinutes, Reason: input.Reason,
		})
		if err != nil {
			writeFailure(w, err)
			return
		}
		writeJSON(w, http.StatusOK, struct {
			Availability Snapshot `json:"availability"`
			Replay       bool     `json:"replay"`
		}{Availability: snapshot, Replay: replay})
	})
	return mux, nil
}

// The origin-bound owner grant is not a native session. Both enter the same
// Store authorization and persistence service through the existing route.
func availabilityRequestCredential(r *http.Request, operation string) (availabilityCredential, bool) {
	if len(r.Header.Values("Origin")) != 0 {
		token, ok := identityaccess.BrowserOwnerGrant(r.Header)
		return availabilityCredential{token: token, operation: operation}, ok
	}
	token, ok := identityaccess.Bearer(r.Header)
	return availabilityCredential{token: token}, ok
}

// NewMerchantStandingHandler exposes only the current Merchant's owned Store read.
func NewMerchantStandingHandler(identity IdentitySessions, reader MerchantStoreLister) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" || !jsonwire.ReadEmpty(r) {
			writeFailure(w, ErrInvalidChange)
			return
		}
		if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
			writeFailure(w, ErrForbidden)
			return
		}
		var standing MerchantStoreStanding
		var err error
		if token, ok := identityaccess.Bearer(r.Header); ok {
			standing, err = listMerchantStores(r.Context(), token, identity, reader)
		} else if token, ok := identityaccess.BrowserOwnerGrant(r.Header); ok {
			resolver, available := identity.(interface {
				ResolveBrowserOwnerGrant(context.Context, string, string) (VerifiedActor, error)
			})
			if !available {
				writeFailure(w, ErrIdentityUnavailable)
				return
			}
			standing, err = readMerchantStores(r.Context(), func(ctx context.Context) (VerifiedActor, error) {
				return resolver.ResolveBrowserOwnerGrant(ctx, token, "listCurrentMerchantStores")
			}, reader)
		} else {
			writeFailure(w, ErrUnauthorized)
			return
		}
		if err != nil {
			writeFailure(w, err)
			return
		}
		writeJSON(w, http.StatusOK, standing)
	})
}

// Decode a single bounded JSON object using the native strict decoder.
func decodeUniqueJSON(w http.ResponseWriter, r *http.Request, limit int64, target any) error {
	body, ok := jsonwire.ReadCommand(w, r, limit)
	body = bytes.Trim(body, " \t\r\n")
	if !ok || len(body) == 0 || body[0] != '{' || jsonv2.Unmarshal(body, target, jsonv2.RejectUnknownMembers(true)) != nil {
		return ErrInvalidChange
	}
	return nil
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeFailure(w http.ResponseWriter, err error) {
	code := http.StatusInternalServerError
	category := "OWNER_UNAVAILABLE"
	switch {
	case errors.Is(err, ErrUnauthorized):
		code, category = http.StatusUnauthorized, "UNAUTHENTICATED"
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	case errors.Is(err, ErrIdentityUnavailable):
		code, category = http.StatusServiceUnavailable, "IDENTITY_OWNER_UNAVAILABLE"
	case errors.Is(err, ErrForbidden):
		code, category = http.StatusForbidden, "STORE_OPERATION_FORBIDDEN"
	case errors.Is(err, ErrStoreMissing):
		code, category = http.StatusNotFound, "STORE_NOT_FOUND"
	case errors.Is(err, ErrVersionConflict):
		code, category = http.StatusConflict, "STORE_AVAILABILITY_VERSION_CONFLICT"
	case errors.Is(err, ErrPolicyVersionConflict):
		code, category = http.StatusConflict, "OPERATIONAL_POLICY_VERSION_CONFLICT"
	case errors.Is(err, ErrOperationConflict):
		code, category = http.StatusConflict, "IDEMPOTENCY_KEY_REUSED"
	case errors.Is(err, ErrInvalidChange), errors.Is(err, ErrInvalidSchedule), errors.Is(err, ErrInvalidTimezone):
		code, category = http.StatusBadRequest, "INVALID_OPERATIONAL_CHANGE"
	case errors.Is(err, ErrUnknownResult):
		code, category = http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN"
	case errors.Is(err, ErrStoreOwnerUnavailable):
		code, category = http.StatusServiceUnavailable, "STORE_OWNER_UNAVAILABLE"
	case errors.Is(err, ErrPolicyUnavailable):
		code, category = http.StatusServiceUnavailable, "OPERATIONAL_POLICY_UNAVAILABLE"
	}
	writeJSON(w, code, struct {
		Code string `json:"code"`
	}{Code: category})
}
