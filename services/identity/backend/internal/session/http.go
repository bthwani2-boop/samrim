package session

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

type Handler struct{ verifier *Verifier }

func NewHandler(v *Verifier) http.Handler { return &Handler{verifier: v} }

func respond(w http.ResponseWriter, status int, value any) {
	// Serialize the entire response before publishing HTTP status. An encoding
	// failure means the receipt is unavailable, not that a durable effect
	// rolled back. Keep existing owner cookie transitions and CORS headers.
	data, err := json.Marshal(value)
	if err != nil {
		status = http.StatusServiceUnavailable
		data = []byte("{\"error\":\"OWNER_UNAVAILABLE\"}")
		w.Header().Del("WWW-Authenticate")
	}
	noStore(w)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(data, '\n'))
}

// admitAuthorization is the single HTTP ingress for protected Identity routes.
// It only admits the credential representation; owner operations independently
// verify current session, role, permission and durable authority.
func admitAuthorization(w http.ResponseWriter, headers http.Header) (string, [32]byte, bool) {
	values := headers.Values("Authorization")
	if len(values) == 1 {
		if digest, err := bearerDigest(values[0]); err == nil {
			return values[0], digest, true
		}
	}
	w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
	respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
	return "", [32]byte{}, false
}

func noStore(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
}

// Native credentials are never admitted through a browser transport. The
// absence of these fields is not authentication; each operation independently
// verifies its credential and authority. Undici sends Sec-Fetch-Mode alone
// for native server-side fetch; retain that existing transport.
func nativeRequestMetadata(r *http.Request) bool {
	for _, field := range []string{"Origin", "Cookie", "Sec-Fetch-Site", "Sec-Fetch-Dest", "Sec-Fetch-User",
		"Access-Control-Request-Method", "Access-Control-Request-Headers", "Access-Control-Request-Private-Network"} {
		if len(r.Header.Values(field)) != 0 {
			return false
		}
	}
	return true
}

func admitNativeTransport(w http.ResponseWriter, r *http.Request) bool {
	noStore(w)
	if !nativeRequestMetadata(r) {
		respond(w, http.StatusForbidden, map[string]string{"error": "FORBIDDEN"})
		return false
	}
	return true
}

// admitsJSONMedia admits only the HTTP JSON profile shared by the owner contracts:
// one media value, ASCII whitespace and at most one explicit UTF-8 charset.
func admitsJSONMedia(values []string) bool {
	if len(values) != 1 || strings.ContainsFunc(values[0], func(r rune) bool {
		return r != '\t' && (r < ' ' || r > '~')
	}) {
		return false
	}
	media, parameter, found := strings.Cut(strings.ToLower(values[0]), ";")
	if strings.Trim(media, " \t") != "application/json" {
		return false
	}
	if !found {
		return true
	}
	name, value, assigned := strings.Cut(parameter, "=")
	value = strings.Trim(value, " \t")
	return assigned && strings.Trim(name, " \t") == "charset" &&
		(value == "utf-8" || value == `"utf-8"`)
}

// admitsRequestEnvelope covers the common request-target and metadata profile.
// Native net/http owns transfer decoding and canonical header names. No
// authority or representation metadata may arrive in trailers.
func admitsRequestEnvelope(r *http.Request) bool {
	return r.Context().Err() == nil &&
		r.URL != nil && r.URL.RawPath == "" && r.URL.RawQuery == "" && !r.URL.ForceQuery && r.URL.Fragment == "" &&
		len(r.Header.Values("Content-Encoding")) == 0 &&
		len(r.Header.Values("Trailer")) == 0 && len(r.Trailer) == 0
}

// admitEmptyRequest confirms EOF before owner access, including HTTP/2
// streams whose declared length is zero.
func admitEmptyRequest(r *http.Request) bool {
	if !admitsRequestEnvelope(r) || r.ContentLength != 0 ||
		len(r.TransferEncoding) != 0 || len(r.Header.Values("Content-Type")) != 0 {
		return false
	}
	if r.Body != nil {
		var probe [1]byte
		if n, err := io.ReadFull(r.Body, probe[:]); n != 0 || err != io.EOF {
			return false
		}
	}
	return admitsRequestEnvelope(r)
}

// admitJSONRequest is the header-only admission step used before credential
// and owner checks. Chunked transfer or native HTTP/2 streaming may carry a
// bounded document; neither can change its representation after EOF.
func admitJSONRequest(r *http.Request, maxBody int64) bool {
	if !admitsRequestEnvelope(r) || !admitsJSONMedia(r.Header.Values("Content-Type")) ||
		r.Body == nil || r.ContentLength == 0 || r.ContentLength < -1 || r.ContentLength > maxBody {
		return false
	}
	return len(r.TransferEncoding) == 0 ||
		(len(r.TransferEncoding) == 1 && r.TransferEncoding[0] == "chunked" && r.ContentLength == -1)
}

// readJSONRequest is the only bounded request-body reader for Identity JSON
// commands. Return the original complete bytes for the native strict decoder,
// never a normalized or re-encoded credential. Native server read timeouts
// bound the stream; the existing per-operation byte limits remain in force.
func readJSONRequest(w http.ResponseWriter, r *http.Request, maxBody int64) ([]byte, bool) {
	if !admitJSONRequest(r, maxBody) {
		return nil, false
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil || len(raw) == 0 ||
		(r.ContentLength >= 0 && int64(len(raw)) != r.ContentLength) ||
		!admitsRequestEnvelope(r) {
		return nil, false
	}
	return raw, true
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !admitNativeTransport(w, r) {
		return
	}
	const permissionPath = "/v1/operators/me/permissions/"
	isSession := r.URL.Path == "/v1/sessions/current"
	isMerchantAdmission := r.URL.Path == "/v1/actors/me/merchant-role"
	isMerchantReentry := r.URL.Path == "/v1/actors/me/merchant-session"
	permission := ""
	if strings.HasPrefix(r.URL.Path, permissionPath) {
		permission = strings.TrimPrefix(r.URL.Path, permissionPath)
	}
	if !isSession && !isMerchantAdmission && !isMerchantReentry && !isOperatorPermission(permission) {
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
		respond(w, http.StatusOK, principal)
	} else {
		respond(w, http.StatusOK, struct {
			ActorID    string `json:"actorId"`
			Permission string `json:"permission"`
		}{principal.ActorID, permission})
	}
}
