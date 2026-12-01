package session

import (
	"context"
	jsonv2 "encoding/json/v2"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"
	"time"
)

const operatorPermissionManagementPrefix = "/v1/operators/"

// OperatorPermissionManager is implemented only by the canonical Identity
// owner. A transport cannot mint a principal or select the bootstrap actor.
type OperatorPermissionManager interface {
	ManageOperatorPermission(context.Context, string, OperatorPermissionCommand) (OperatorPermissionResult, error)
}

type OperatorPermissionManagementHandler struct {
	owner OperatorPermissionManager
}

func NewOperatorPermissionManagementHandler(owner OperatorPermissionManager) http.Handler {
	return &OperatorPermissionManagementHandler{owner: owner}
}

// Native strict JSON rejects duplicate names, invalid UTF-8 and invalid
// Unicode escapes without normalizing distinct permission commands.
func decodeOperatorPermissionPayload(body io.Reader, target, permission string) (OperatorPermissionCommand, error) {
	var wire struct {
		State           *string `json:"state"`
		ExpectedVersion *int64  `json:"expectedVersion"`
		OperationID     *string `json:"operationId"`
		Reason          *string `json:"reason"`
	}
	if err := jsonv2.UnmarshalRead(body, &wire, jsonv2.RejectUnknownMembers(true)); err != nil ||
		wire.State == nil || wire.ExpectedVersion == nil || wire.OperationID == nil || wire.Reason == nil {
		return OperatorPermissionCommand{}, ErrOperatorAdminInvalid
	}
	command := OperatorPermissionCommand{TargetActorID: target, Permission: permission, State: *wire.State, ExpectedVersion: *wire.ExpectedVersion, OperationID: *wire.OperationID, Reason: *wire.Reason}
	if err := validateOperatorPermissionCommand(command); err != nil {
		return OperatorPermissionCommand{}, err
	}
	return command, nil
}
func (h *OperatorPermissionManagementHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	// A valid 500-character Unicode reason can be JSON-escaped as 12 bytes
	// per code point (surrogate pairs); the decoded 10–500-char limit remains
	// enforced by the canonical command validator.
	const maxBody = 8192
	if r.Method != http.MethodPatch {
		w.Header().Set("Allow", "PATCH")
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if r.URL.RawQuery != "" || r.URL.Fragment != "" {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	remainder, valid := strings.CutPrefix(r.URL.Path, operatorPermissionManagementPrefix)
	parts := strings.Split(remainder, "/")
	if !valid || len(parts) != 3 || parts[1] != "permissions" ||
		!operatorAdminID.MatchString(parts[0]) || !isOperatorPermission(parts[2]) {
		respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	if r.ContentLength > maxBody {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	authorizations := r.Header.Values("Authorization")
	if len(authorizations) != 1 {
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
		return
	}
	// Even if a future caller injects a permissive manager implementation,
	// malformed credentials never pass through the mutation transport.
	if _, err = bearerDigest(authorizations[0]); err != nil {
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBody)
	cmd, err := decodeOperatorPermissionPayload(r.Body, parts[0], parts[2])
	if err != nil {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	if h == nil || h.owner == nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	result, err := h.owner.ManageOperatorPermission(ctx, authorizations[0], cmd)
	switch {
	case errors.Is(err, ErrUnauthorized):
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
	case errors.Is(err, ErrOperatorAdminForbidden), errors.Is(err, ErrForbidden):
		respond(w, http.StatusForbidden, map[string]string{"error": "FORBIDDEN"})
	case errors.Is(err, ErrOperatorAdminTargetNotFound):
		respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
	case errors.Is(err, ErrOperatorAdminConflict):
		respond(w, http.StatusConflict, map[string]string{"error": "CONFLICT"})
	case errors.Is(err, ErrOperatorAdminInvalid):
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
	case err != nil:
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
	default:
		respond(w, http.StatusOK, result)
	}
}
