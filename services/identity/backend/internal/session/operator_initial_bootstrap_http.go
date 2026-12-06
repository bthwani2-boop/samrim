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
	OperatorInitialRegistrationOptionsPath = "/v1/operators/passkey/bootstrap/options"
	OperatorInitialRegistrationFinishPath  = "/v1/operators/passkey/bootstrap"
)

type operatorInitialRegistrationHandler struct{ owner *OperatorPasskeyAuth }

func NewOperatorInitialRegistrationHandler(owner *OperatorPasskeyAuth) http.Handler {
	return &operatorInitialRegistrationHandler{owner: owner}
}

func parseInitialRegistrationBody(raw []byte, finish bool) (string, string, jsontext.Value, error) {
	// Options and completion have distinct closed request schemas. Raw
	// credential objects retain browser extension fields and original bytes,
	// while native JSON v2 rejects malformed or ambiguous nested values.
	if !finish {
		var body struct {
			Proof string `json:"proof"`
		}
		if err := jsonv2.Unmarshal(raw, &body, jsonv2.RejectUnknownMembers(true)); err != nil {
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
	if err := jsonv2.Unmarshal(raw, &body, jsonv2.RejectUnknownMembers(true)); err != nil ||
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
	if !admitNativeTransport(w, r) {
		return
	}
	start := r.URL.Path == OperatorInitialRegistrationOptionsPath
	if !start && r.URL.Path != OperatorInitialRegistrationFinishPath {
		respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	serveNativeOperatorEnrollment(w, r, h.owner, start, false)
}

func serveNativeOperatorEnrollment(w http.ResponseWriter, r *http.Request, owner *OperatorPasskeyAuth, start, recovery bool) {
	w.Header().Set("Allow", "POST")
	if r.Method != http.MethodPost {
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	for _, name := range []string{"Authorization", "X-Actor-ID", "X-Role"} {
		if len(r.Header.Values(name)) != 0 {
			respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
			return
		}
	}
	serveOperatorEnrollment(w, r, owner, start, recovery)
}

// All enrollment commands use the same proof-bound owner operations. This
// function is called only after the appropriate native or exact browser gate.
func serveOperatorEnrollment(w http.ResponseWriter, r *http.Request, owner *OperatorPasskeyAuth, start, recovery bool) {
	if !admitJSONRequest(r, 65536) {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	if owner == nil || (recovery && !owner.recoveryAvailable()) || (!recovery && !owner.initialOwnerAvailable()) {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		return
	}
	raw, ok := readJSONRequest(w, r, 65536)
	if !ok {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	proof, ceremonyID, credential, err := parseInitialRegistrationBody(raw, !start)
	if err != nil {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	status := http.StatusOK
	var result any
	if start {
		if recovery {
			result, err = owner.BeginRecovery(ctx, proof)
		} else {
			result, err = owner.BeginInitialOperatorRegistration(ctx, proof)
		}
	} else if recovery {
		err = owner.FinishRecovery(ctx, proof, ceremonyID, credential)
		result = map[string]bool{"recovered": true}
	} else {
		err = owner.FinishInitialOperatorRegistration(ctx, proof, ceremonyID, credential)
		status = http.StatusCreated
		result = map[string]bool{"registered": true}
	}
	switch {
	case errors.Is(err, ErrUnauthorized), errors.Is(err, ErrInitialOperatorBootstrapUnavailable):
		respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
	case err != nil:
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
	default:
		respond(w, status, result)
	}
}
