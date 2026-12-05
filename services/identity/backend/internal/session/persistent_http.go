package session

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// Dedicated session lifecycle endpoints. Tokens are accepted only in one
// Authorization header, never URL parameters, JSON or browser-visible logs.
type persistentHTTP struct{ owner PersistentOwner }

func NewPersistentSessionHandler(owner PersistentOwner) http.Handler {
	return &persistentHTTP{owner: owner}
}

const PersistentStartPath = "/v1/sessions/persistent"
const PersistentRefreshPath = "/v1/sessions/refresh"

var sessionContextEncoding = regexp.MustCompile(`^(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})+$`)

// The optional context constrains refresh-family rotation and retirement.
// It never supplies a principal or grants authority. Decode one ASCII header.
func persistentFamilyContext(r *http.Request) (*SessionContext, bool) {
	values := r.Header.Values("X-Session-Context")
	if len(values) == 0 {
		return nil, true
	}
	if r.URL.Path != PersistentRefreshPath || (r.Method != http.MethodDelete && r.Method != http.MethodPost) {
		return nil, false
	}
	return parsePersistentContext(values)
}

func parsePersistentContext(values []string) (*SessionContext, bool) {
	if len(values) == 0 {
		return nil, true
	}
	if len(values) != 1 ||
		len(values[0]) > 400 || strings.ContainsFunc(values[0], func(c rune) bool { return c < 33 || c > 126 }) {
		return nil, false
	}
	role, encoded, ok := strings.Cut(values[0], ":")
	actor, err := url.PathUnescape(encoded)
	if !ok || err != nil || !sessionContextEncoding.MatchString(encoded) || !validSessionContext(actor, role) {
		return nil, false
	}
	return &SessionContext{ActorID: actor, Role: role}, true
}

func (h *persistentHTTP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if !admitNativeTransport(w, r) {
		return
	}
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("X-Frame-Options", "DENY")
	if r.URL.Path != PersistentStartPath && r.URL.Path != PersistentRefreshPath {
		respond(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"})
		return
	}
	start := r.URL.Path == PersistentStartPath
	if start {
		w.Header().Set("Allow", "POST")
	} else {
		w.Header().Set("Allow", "POST, DELETE")
	}
	if (start && r.Method != http.MethodPost) || (!start && r.Method != http.MethodPost && r.Method != http.MethodDelete) {
		respond(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"})
		return
	}
	if !admitEmptyRequest(r) {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	expected, valid := persistentFamilyContext(r)
	if !valid {
		respond(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"})
		return
	}
	_, digest, admitted := admitAuthorization(w, r.Header)
	if !admitted {
		return
	}
	if h == nil || h.owner == nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	var result any
	var err error
	status := http.StatusOK
	switch {
	case start:
		result, err = h.owner.StartPersistent(ctx, digest)
		status = http.StatusCreated
	case r.Method == http.MethodPost:
		result, err = h.owner.RotatePersistent(ctx, digest, expected)
	default:
		err = h.owner.EndPersistent(ctx, digest, expected)
		status = http.StatusNoContent
	}
	if errors.Is(err, ErrUnauthorized) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		respond(w, http.StatusUnauthorized, map[string]string{"error": "UNAUTHORIZED"})
		return
	}
	if errors.Is(err, ErrPersistentContextChanged) {
		respond(w, http.StatusConflict, map[string]string{"error": "SESSION_CONTEXT_CHANGED"})
		return
	}
	if errors.Is(err, ErrPersistenceExists) || errors.Is(err, ErrRecentRefreshConflict) {
		respond(w, http.StatusConflict, map[string]string{"error": "CONFLICT"})
		return
	}
	if err != nil {
		respond(w, http.StatusServiceUnavailable, map[string]string{"error": "OWNER_UNAVAILABLE"})
		return
	}
	if status == http.StatusNoContent {
		w.WriteHeader(status)
		return
	}
	respond(w, status, result)
}
