package session

import (
	"context"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	OperatorInitialRegistrationOptionsPath = "/v1/operators/passkey/bootstrap/options"
	OperatorInitialRegistrationFinishPath  = "/v1/operators/passkey/bootstrap"
)

type operatorInitialRegistrationHandler struct{ owner *OperatorPasskeyAuth }

func NewOperatorInitialRegistrationHandler(owner *OperatorPasskeyAuth) http.Handler {
	return &operatorInitialRegistrationHandler{owner: owner}
}

func parseInitialRegistrationBody(r io.Reader, finish bool) (string, string, jsontext.Value, error) {
	// Options and completion have distinct closed request schemas. Raw
	// credential objects retain browser extension fields and original bytes,
	// while native JSON v2 rejects malformed or ambiguous nested values.
	if !finish {
		var body struct {
			Proof string `json:"proof"`
		}
		if err := jsonv2.UnmarshalRead(r, &body, jsonv2.RejectUnknownMembers(true)); err != nil {
			return "", "", nil, ErrUnauthorized
		}
		if _, ok := decodeInitialProof(body.Proof); !ok {
			return "", "", nil, ErrUnauthorized
		}
		return body.Proof, "", nil, nil
	}
	var body struct {
		Proof      string         `json:"proof"`
		CeremonyID string         `json:"ceremonyId"`
		Credential jsontext.Value `json:"credential"`
	}
	if err := jsonv2.UnmarshalRead(r, &body, jsonv2.RejectUnknownMembers(true)); err != nil ||
		body.Credential.Kind() != '{' {
		return "", "", nil, ErrUnauthorized
	}
	if _, ok := decodeInitialProof(body.Proof); !ok {
		return "", "", nil, ErrUnauthorized
	}
	if _, ok := decodeInitialProof(body.CeremonyID); !ok {
		return "", "", nil, ErrUnauthorized
	}
	return body.Proof, body.CeremonyID, body.Credential, nil
}

func (h *operatorInitialRegistrationHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	noStore(w)
	start := r.URL.Path == OperatorInitialRegistrationOptionsPath
	finish := r.URL.Path == OperatorInitialRegistrationFinishPath
	if !start && !finish {
		respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	w.Header().Set("Allow", "POST")
	if r.Method != http.MethodPost {
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	// The token cannot travel in a URL, cookie, header impersonation field, or
	// cross-origin browser request. BFF checks same-origin before proxying.
	if r.URL.RawQuery != "" || r.URL.Fragment != "" ||
		len(r.Header.Values("Authorization")) > 0 ||
		len(r.Header.Values("X-Actor-ID")) > 0 ||
		len(r.Header.Values("X-Role")) > 0 ||
		strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type"))) != "application/json" ||
		r.ContentLength > 65536 || r.ContentLength == 0 {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	if h == nil || h.owner == nil || !h.owner.initialOwnerAvailable() {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 65536)
	proof, ceremonyID, credential, err := parseInitialRegistrationBody(r.Body, finish)
	if err != nil {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if start {
		options, e := h.owner.BeginInitialOperatorRegistration(ctx, proof)
		switch {
		case errors.Is(e, ErrUnauthorized), errors.Is(e, ErrInitialOperatorBootstrapUnavailable):
			respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
		case e != nil:
			respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		default:
			respond(w, http.StatusOK, options)
		}
		return
	}
	e := h.owner.FinishInitialOperatorRegistration(ctx, proof, ceremonyID, credential)
	switch {
	case errors.Is(e, ErrUnauthorized), errors.Is(e, ErrInitialOperatorBootstrapUnavailable):
		respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
	case e != nil:
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
	default:
		respond(w, http.StatusCreated, map[string]bool{"registered": true})
	}
}
