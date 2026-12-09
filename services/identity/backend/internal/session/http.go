package session

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
)

type Handler struct{ verifier *Verifier }

const nativeSessionViewHeader = "X-Session-View"

type currentIdentitySession struct {
	ActorID          string    `json:"actorId"`
	Role             string    `json:"role"`
	SessionExpiresAt time.Time `json:"sessionExpiresAt"`
	FamilyID         string    `json:"familyId,omitempty"`
}

func NewHandler(v *Verifier) http.Handler { return &Handler{verifier: v} }

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !admitNativeTransport(w, r) {
		return
	}
	const permissionPath = "/v1/operators/me/permissions/"
	isSession := r.URL.Path == "/v1/sessions/current"
	isMerchantAdmission := r.URL.Path == "/v1/actors/me/merchant-role"
	isMerchantReentry := r.URL.Path == "/v1/actors/me/merchant-session"
	const setPath = "/v1/operators/me/permission-sets/"
	var permissions []string
	isSet := strings.HasPrefix(r.URL.Path, setPath)
	if isSet {
		permissions = strings.Split(strings.TrimPrefix(r.URL.Path, setPath), ",")
	}
	permission := ""
	if strings.HasPrefix(r.URL.Path, permissionPath) {
		permission = strings.TrimPrefix(r.URL.Path, permissionPath)
	}
	if !isSession && !isMerchantAdmission && !isMerchantReentry && !isOperatorPermission(permission) && !(isSet && len(permissions) >= 2 && validOperatorPermissions(permissions)) {
		respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	logout := isSession && r.Method == http.MethodDelete
	switch {
	case isSession:
		w.Header().Set("Allow", "GET, DELETE")
	case isMerchantAdmission || isMerchantReentry:
		w.Header().Set("Allow", "POST")
	default:
		w.Header().Set("Allow", "GET")
	}
	if ((isMerchantAdmission || isMerchantReentry) && r.Method != http.MethodPost) ||
		(!isMerchantAdmission && !isMerchantReentry && r.Method != http.MethodGet && !logout) {
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if !admitEmptyRequest(r) {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	view := r.Header.Values(nativeSessionViewHeader)
	includeFamily := isSession && !logout && len(view) == 1 && view[0] == "persistent"
	if len(view) != 0 && !includeFamily {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	if h == nil || h.verifier == nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		return
	}
	authorization, _, admitted := admitAuthorization(w, r.Header)
	if !admitted {
		return
	}
	var principal Principal
	var admission IssuedRoleSession
	var err error
	if isMerchantAdmission {
		admission, err = h.verifier.AdmitMerchant(ctx, authorization)
	} else if isMerchantReentry {
		admission, err = h.verifier.ResumeMerchant(ctx, authorization)
	} else if logout {
		err = h.verifier.Revoke(ctx, authorization)
	} else if isSession {
		principal, err = h.verifier.Verify(ctx, authorization)
	} else if isSet {
		principal, err = h.verifier.VerifyPermissions(ctx, authorization, permissions)
	} else {
		principal, err = h.verifier.VerifyPermission(ctx, authorization, permission)
	}
	if errors.Is(err, ErrUnauthorized) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
		return
	}
	if errors.Is(err, ErrMerchantNotActive) {
		respond(w, http.StatusForbidden, map[string]string{"error": "MERCHANT_NOT_ACTIVE"})
		return
	}
	if errors.Is(err, ErrMerchantAlreadyProvisioned) {
		respond(w, http.StatusConflict, map[string]string{"error": "ALREADY_PROVISIONED"})
		return
	}
	if errors.Is(err, ErrVerificationRequired) {
		respond(w, http.StatusForbidden, map[string]string{"error": "VERIFICATION_REQUIRED"})
		return
	}
	if errors.Is(err, ErrForbidden) {
		respond(w, http.StatusForbidden, map[string]string{"error": "FORBIDDEN"})
		return
	}
	if err != nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		return
	}
	if isMerchantAdmission {
		respond(w, http.StatusCreated, admission)
	} else if isMerchantReentry {
		respond(w, http.StatusOK, admission)
	} else if logout {
		w.WriteHeader(http.StatusNoContent)
	} else if isSession {
		result := currentIdentitySession{ActorID: principal.ActorID, Role: principal.Role, SessionExpiresAt: principal.ExpiresAt}
		if includeFamily {
			result.FamilyID = principal.familyID
		}
		respond(w, http.StatusOK, result)
	} else if isSet {
		respond(w, http.StatusOK, struct {
			ActorID     string   `json:"actorId"`
			Permissions []string `json:"permissions"`
		}{principal.ActorID, permissions})
	} else {
		respond(w, http.StatusOK, struct {
			ActorID    string `json:"actorId"`
			Permission string `json:"permission"`
		}{principal.ActorID, permission})
	}
}
