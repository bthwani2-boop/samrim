package main

import (
	"net/http"
	"path"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
)

// Private browser transport derives preflight admission from the mounted
// owner. No synthetic request enters authentication or domain execution.
type ownerRouteAdmission interface {
	AllowsMethod(*http.Request, string) bool
}

func admitsOwnerMethod(next http.Handler, r *http.Request, method string) bool {
	switch method {
	case http.MethodGet, http.MethodPatch, http.MethodPost:
	default:
		return false
	}
	switch owner := next.(type) {
	case *http.ServeMux:
		probe := r.Clone(r.Context())
		probe.Method = method
		_, pattern := owner.Handler(probe)
		return strings.HasPrefix(pattern, method+" ")
	case ownerRouteAdmission:
		return owner.AllowsMethod(r, method)
	default:
		return false
	}
}

// This is a bearer-only browser boundary. Origin admission is not actor
// authority; actual domain handlers still verify the current bearer, role
// and resource scope. A denied preflight never advertises a CORS grant.
func privateOwnerCORS(next http.Handler, origins map[string]bool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		headers := w.Header()
		headers.Set("Cache-Control", "no-store")
		headers.Set("Vary", browseraccess.PreflightVary)
		supplied := r.Header.Values("Origin")
		requested := r.Header.Values("Access-Control-Request-Method")
		fields := r.Header.Values("Access-Control-Request-Headers")
		privateNetwork := r.Header.Values("Access-Control-Request-Private-Network")
		deny := func() { w.WriteHeader(http.StatusForbidden) }

		if len(supplied) == 0 {
			if len(requested)+len(fields)+len(privateNetwork) != 0 {
				deny()
				return
			}
			next.ServeHTTP(w, r)
			return
		}
		origin := browseraccess.Origin(r, origins)
		if origin == "" || len(r.Header.Values("Cookie")) != 0 || len(privateNetwork) != 0 ||
			r.URL.RawPath != "" || r.URL.Path != path.Clean(r.URL.Path) || r.URL.ForceQuery ||
			r.URL.Fragment != "" {
			deny()
			return
		}
		if r.Method == http.MethodOptions {
			method, ok := browseraccess.Preflight(r, "authorization", "content-type")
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
		if len(requested)+len(fields) != 0 {
			deny()
			return
		}
		headers.Set("Access-Control-Allow-Origin", origin)
		next.ServeHTTP(w, r)
	})
}
