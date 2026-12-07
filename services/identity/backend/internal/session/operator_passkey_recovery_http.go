package session

import "net/http"

const (
	OperatorPasskeyRecoveryOptionsPath = "/v1/operators/passkey/recovery/options"
	OperatorPasskeyRecoveryFinishPath  = "/v1/operators/passkey/recovery"
)

type operatorPasskeyRecoveryHandler struct{ owner *OperatorPasskeyAuth }

func NewOperatorPasskeyRecoveryHandler(owner *OperatorPasskeyAuth) http.Handler {
	return &operatorPasskeyRecoveryHandler{owner: owner}
}

func (h *operatorPasskeyRecoveryHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !admitNativeTransport(w, r) {
		return
	}
	start := r.URL.Path == OperatorPasskeyRecoveryOptionsPath
	if !start && r.URL.Path != OperatorPasskeyRecoveryFinishPath {
		respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	serveNativeOperatorEnrollment(w, r, h.owner, start, true)
}
