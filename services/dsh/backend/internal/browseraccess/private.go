package browseraccess

import (
	"context"
	"net/http"
	"path"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

// Browser admission is transport metadata local to this DSH request, never
// actor authority. Only Private creates it, after checking the owner route
// and the explicitly configured origin.
type admissionKey struct{}
type admission struct {
	origin string
	method string
	target string
}

// NativeOrAdmitted replaces the domain-specific BFF-only origin guards.
// An unmounted domain handler still fails closed for browser requests.
// No request header can manufacture this request-scoped admission.
func NativeOrAdmitted(r *http.Request) bool {
	origins := r.Header.Values("Origin")
	value, admitted := r.Context().Value(admissionKey{}).(admission)
	// Ambient credentials and preflight metadata are never part of a
	// dispatched owner request. A browser context cannot become native
	// by removing Origin. Server-side fetch may send Sec-Fetch-Mode alone.
	for _, field := range []string{"Cookie", "Access-Control-Request-Method",
		"Access-Control-Request-Headers", "Access-Control-Request-Private-Network"} {
		if len(r.Header.Values(field)) != 0 {
			return false
		}
	}
	if len(origins) == 0 {
		return !admitted && len(r.Header.Values("Sec-Fetch-Site")) == 0 &&
			len(r.Header.Values("Sec-Fetch-Dest")) == 0 && len(r.Header.Values("Sec-Fetch-User")) == 0
	}
	return admitted && len(origins) == 1 && origins[0] == value.origin &&
		len(r.Header.Values("Sec-Fetch-Site")) <= 1 &&
		r.URL != nil && r.Method == value.method && r.URL.RequestURI() == value.target
}

type ownerRouteAdmission interface {
	AllowsMethod(*http.Request, string) bool
}

var privateMethods = [...]string{http.MethodGet, http.MethodPost, http.MethodPatch, http.MethodPut}

// Determine admission from the actual mounted routes, never by executing an
// owner handler. Implicit HEAD, unsupported methods and fallbacks are denied.
func admitsOwnerMethod(next http.Handler, r *http.Request, method string) bool {
	switch method {
	case http.MethodGet, http.MethodPost, http.MethodPatch, http.MethodPut:
	default:
		return false
	}
	switch owner := next.(type) {
	case *http.ServeMux:
		probe := r.Clone(r.Context())
		probe.Method = method
		handler, pattern := owner.Handler(probe)
		if strings.HasPrefix(pattern, method+" ") {
			// Native method patterns do not authorize alternate spellings
			// of ASCII owner paths. Only an explicit domain admission can
			// admit an escaped opaque identifier.
			return r.URL.RawPath == ""
		}
		if pattern == "" || pattern == "/" || strings.Contains(pattern, " ") {
			return false
		}
		domain, ok := handler.(ownerRouteAdmission)
		return ok && domain.AllowsMethod(r, method)
	case ownerRouteAdmission:
		return owner.AllowsMethod(r, method)
	default:
		return false
	}
}

// PrivateMux uses one native route table for dispatch and browser admission.
// A private namespace stays closed even for an unknown child. Other paths
// use the separate public handler without acquiring private admission.
func PrivateMux(mux *http.ServeMux, origins map[string]bool, fallback http.Handler, privatePrefixes ...string) http.Handler {
	private := Private(mux, origins)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, pattern := mux.Handler(r)
		if pattern != "" {
			private.ServeHTTP(w, r)
			return
		}
		for _, method := range privateMethods {
			if admitsOwnerMethod(mux, r, method) {
				private.ServeHTTP(w, r)
				return
			}
		}
		for _, prefix := range privatePrefixes {
			if strings.HasPrefix(r.URL.Path, prefix) {
				private.ServeHTTP(w, r)
				return
			}
		}
		fallback.ServeHTTP(w, r)
	})
}

// Private is the owner-local browser boundary. A browser may present only
// a canonical scoped owner grant, never a native session bearer. Anonymous
// requests remain subject to the actual owner's policy (including public
// interest intake). The native/server contract is originless. Transport
// admission grants no actor or resource authority: the owner verifies the
// exact operation and current Identity decision independently.
func Private(next http.Handler, origins map[string]bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		headers := w.Header()
		headers.Set("Cache-Control", "no-store")
		headers.Set("X-Content-Type-Options", "nosniff")
		headers.Set("Vary", PreflightVary)
		supplied := r.Header.Values("Origin")
		requested := r.Header.Values("Access-Control-Request-Method")
		fields := r.Header.Values("Access-Control-Request-Headers")
		privateNetwork := r.Header.Values("Access-Control-Request-Private-Network")
		deny := func() { w.WriteHeader(http.StatusForbidden) }

		canonicalTarget := r.URL != nil && r.URL.Path == path.Clean(r.URL.Path)
		if len(supplied) == 0 {
			if !NativeOrAdmitted(r) {
				deny()
				return
			}
			// ServeMux may otherwise redirect a noncanonical target before
			// invoking the actual owner, including replaying a write at a
			// different path. The private boundary rejects that target.
			if !canonicalTarget {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		origin := Origin(r, origins)
		if origin == "" || len(r.Header.Values("Cookie")) != 0 || len(privateNetwork) != 0 ||
			len(r.Header.Values("Sec-Fetch-Site")) > 1 ||
			!canonicalTarget || r.URL.ForceQuery ||
			r.URL.Fragment != "" {
			deny()
			return
		}
		if r.Method == http.MethodOptions {
			method, ok := Preflight(r, "authorization", "content-type")
			if !ok || !admitsOwnerMethod(next, r, method) {
				deny()
				return
			}
			headers.Set("Access-Control-Allow-Origin", origin)
			headers.Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			headers.Set("Access-Control-Allow-Methods", method)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if len(requested)+len(fields) != 0 || !admitsOwnerMethod(next, r, r.Method) {
			deny()
			return
		}
		if len(r.Header.Values("Authorization")) != 0 {
			if _, ok := identityaccess.BrowserOwnerGrant(r.Header); !ok {
				deny()
				return
			}
		}
		headers.Set("Access-Control-Allow-Origin", origin)
		ctx := context.WithValue(r.Context(), admissionKey{}, admission{
			origin: origin, method: r.Method, target: r.URL.RequestURI(),
		})
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}
