package session

import (
	"context"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"net/http"
	"time"
)

const (
	OperatorPasskeyOptionsPath = "/v1/operators/passkey/authentication/options"
	OperatorPasskeyFinishPath  = "/v1/operators/passkey/authentication"
)

type operatorPasskeyHandler struct{ owner *OperatorPasskeyAuth }

func NewOperatorPasskeyHandler(owner *OperatorPasskeyAuth) http.Handler {
	return &operatorPasskeyHandler{owner: owner}
}

func (h *operatorPasskeyHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !admitNativeTransport(w, r) {
		return
	}
	start := r.URL.Path == OperatorPasskeyOptionsPath
	finish := r.URL.Path == OperatorPasskeyFinishPath
	if !start && !finish {
		respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	w.Header().Set("Allow", "POST")
	if r.Method != http.MethodPost {
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if r.URL.RawQuery != "" || r.URL.Fragment != "" ||
		len(r.Header.Values("Authorization")) > 0 ||
		len(r.Header.Values("X-Actor-ID")) > 0 {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	if (start && !admitEmptyRequest(r)) || (finish && !admitJSONRequest(r, 65536)) {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	if h == nil || h.owner == nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if start {
		options, err := h.owner.Begin(ctx)
		if err != nil {
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
			return
		}
		respond(w, http.StatusOK, options)
		return
	}
	ceremonyID, credential, ok := readOperatorAssertion(w, r)
	if !ok {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	issued, err := h.owner.Finish(ctx, ceremonyID, credential)
	switch {
	case errors.Is(err, ErrUnauthorized):
		respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
	case err != nil:
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
	default:
		respond(w, http.StatusOK, issued)
	}
}

func readOperatorAssertion(w http.ResponseWriter, r *http.Request) (string, jsontext.Value, bool) {
	raw, ok := readJSONRequest(w, r, 65536)
	if !ok {
		return "", nil, false
	}
	// Decode the full bounded document with the native strict decoder, including
	// nested credential JSON. Preserve its exact bytes for WebAuthn verification.
	var body struct {
		CeremonyID string         `json:"ceremonyId"`
		Credential jsontext.Value `json:"credential"`
	}
	if err := jsonv2.Unmarshal(raw, &body, jsonv2.RejectUnknownMembers(true)); err != nil ||
		body.Credential.Kind() != '{' {
		return "", nil, false
	}
	if _, ok := decodeInitialProof(body.CeremonyID); !ok {
		return "", nil, false
	}
	return body.CeremonyID, body.Credential, true
}
