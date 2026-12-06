package storeaccess

import (
	"errors"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

var (
	ErrRegistrationReceiptNotFound = errors.New("REGISTRATION_RECEIPT_NOT_FOUND")
	ErrRegistrationPolicyChanged   = errors.New("STORE_REGISTRATION_POLICY_CHANGED")
	ErrRegistrationClosed          = errors.New("STORE_REGISTRATION_CLOSED")
	ErrRegistrationInvalid         = errors.New("INVALID_STORE_REGISTRATION")
	ErrPolicyVersionConflict       = errors.New("OPERATIONAL_POLICY_VERSION_CONFLICT")
	ErrPolicyUnavailable           = errors.New("OPERATIONAL_POLICY_UNAVAILABLE")
	ErrInvalidChange               = errors.New("INVALID_OPERATIONAL_CHANGE")
	ErrStoreOwnerUnavailable       = errors.New("STORE_OWNER_UNAVAILABLE")
	ErrStoreMissing                = errors.New("STORE_NOT_FOUND")
	ErrOperationConflict           = errors.New("IDEMPOTENCY_KEY_REUSED")
	ErrUnknownResult               = errors.New("OPERATION_RESULT_UNKNOWN")
)

func WriteFailure(w http.ResponseWriter, err error) {
	code := http.StatusInternalServerError
	category := "OWNER_UNAVAILABLE"
	switch {
	case errors.Is(err, ErrInvalidChange):
		code, category = 400, "INVALID_OPERATIONAL_CHANGE"
	case errors.Is(err, ErrPolicyUnavailable):
		code, category = 503, "OPERATIONAL_POLICY_UNAVAILABLE"
	case errors.Is(err, ErrPolicyVersionConflict):
		code, category = 409, "OPERATIONAL_POLICY_VERSION_CONFLICT"
	case errors.Is(err, ErrRegistrationInvalid):
		code, category = 400, "INVALID_STORE_REGISTRATION"
	case errors.Is(err, ErrRegistrationClosed):
		code, category = 403, "STORE_REGISTRATION_CLOSED"
	case errors.Is(err, ErrRegistrationPolicyChanged):
		code, category = 409, "STORE_REGISTRATION_POLICY_CHANGED"
	case errors.Is(err, ErrRegistrationReceiptNotFound):
		code, category = 404, "REGISTRATION_RECEIPT_NOT_FOUND"
	case errors.Is(err, identityaccess.ErrUnauthorized):
		code, category = http.StatusUnauthorized, "UNAUTHENTICATED"
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	case errors.Is(err, identityaccess.ErrIdentityUnavailable):
		code, category = http.StatusServiceUnavailable, "IDENTITY_OWNER_UNAVAILABLE"
	case errors.Is(err, identityaccess.ErrForbidden):
		code, category = http.StatusForbidden, "STORE_OPERATION_FORBIDDEN"
	case errors.Is(err, ErrStoreMissing):
		code, category = http.StatusNotFound, "STORE_NOT_FOUND"
	case errors.Is(err, ErrOperationConflict):
		code, category = http.StatusConflict, "IDEMPOTENCY_KEY_REUSED"
	case errors.Is(err, ErrUnknownResult):
		code, category = http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN"
	case errors.Is(err, ErrStoreOwnerUnavailable):
		code, category = http.StatusServiceUnavailable, "STORE_OWNER_UNAVAILABLE"
	}
	jsonwire.WriteJSON(w, code, struct {
		Code string `json:"code"`
	}{Code: category})
}
