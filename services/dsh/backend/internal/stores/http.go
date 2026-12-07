package stores

import (
	"errors"
	"net/http"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

// MountAvailabilityRoutes exposes owner-guarded availability reads and updates.
// Mount it only after the canonical Store schema, current Identity verifier,
// Store-grant checks and DSH operational policy source are actually wired.
func MountAvailabilityRoutes(mux *http.ServeMux, service *AvailabilityService) (http.Handler, error) {
	if mux == nil || service == nil {
		return nil, identityaccess.ErrUnauthorized
	}
	mux.HandleFunc("GET /v1/stores/{storeID}/availability", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
			writeFailure(w, identityaccess.ErrForbidden)
			return
		}
		if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" || !jsonwire.ReadEmpty(r) {
			writeFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		credential, ok := availabilityRequestCredential(r, "getStoreOperationalAvailability")
		if !ok {
			writeFailure(w, identityaccess.ErrUnauthorized)
			return
		}
		snapshot, err := service.readForActor(r.Context(), credential, r.PathValue("storeID"))
		if err != nil {
			writeFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, snapshot)
	})
	mux.HandleFunc("PATCH /v1/stores/{storeID}/availability", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
			writeFailure(w, identityaccess.ErrForbidden)
			return
		}
		if r.Method != http.MethodPatch || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" {
			writeFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		credential, ok := availabilityRequestCredential(r, "updateStoreOperationalAvailability")
		if !ok {
			writeFailure(w, identityaccess.ErrUnauthorized)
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
		if jsonwire.DecodeObject(w, r, 16*1024, &input) != nil {
			writeFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		if input.ExpectedVersion == nil || input.Weekly == nil || input.PreparationMinutes == nil {
			writeFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		weekly := make([]WeeklyWindow, 0, len(*input.Weekly))
		for _, slot := range *input.Weekly {
			if slot.Weekday == nil || slot.Opens == nil || slot.Closes == nil {
				writeFailure(w, storeaccess.ErrInvalidChange)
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
				writeFailure(w, storeaccess.ErrInvalidChange)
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
		jsonwire.WriteJSON(w, http.StatusOK, struct {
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

// Store availability and policy outcomes delegate common Store results to storeaccess.
func writeFailure(w http.ResponseWriter, err error) {
	var code int
	var category string
	switch {
	case errors.Is(err, ErrVersionConflict):
		code, category = http.StatusConflict, "STORE_AVAILABILITY_VERSION_CONFLICT"
	case errors.Is(err, ErrInvalidSchedule), errors.Is(err, ErrInvalidTimezone):
		code, category = http.StatusBadRequest, "INVALID_OPERATIONAL_CHANGE"
	case errors.Is(err, ErrInvalidStoreProfile):
		code, category = http.StatusBadRequest, "INVALID_STORE_PROFILE"
	default:
		storeaccess.WriteFailure(w, err)
		return
	}
	jsonwire.WriteJSON(w, code, struct {
		Code string `json:"code"`
	}{Code: category})
}
