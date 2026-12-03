// Package browseraccess owns DSH's common browser wire admission. The
// mounted domain handlers retain route, method, identity and resource authority.
package browseraccess

import (
	"net/http"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

const PreflightVary = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"

// Origin returns only an explicitly admitted, unambiguous serialized origin.
func Origin(r *http.Request, origins map[string]bool) string {
	values := r.Header.Values("Origin")
	if len(values) == 1 && values[0] != "" && values[0] != "null" && origins[values[0]] {
		return values[0]
	}
	return ""
}

// Preflight admits the credential-free, bodyless CORS request representation.
// The caller supplies its own allowed header names and verifies the actual
// mounted route/method before granting CORS. Never dispatch an owner command.
func Preflight(r *http.Request, allowedHeaders ...string) (string, bool) {
	method := r.Header.Values("Access-Control-Request-Method")
	if r.Method != http.MethodOptions || len(method) != 1 || method[0] == "" ||
		len(r.Header.Values("Cookie")) != 0 || len(r.Header.Values("Authorization")) != 0 ||
		len(r.Header.Values("Access-Control-Request-Private-Network")) != 0 || !jsonwire.ReadEmpty(r) {
		return "", false
	}
	seen := make(map[string]bool)
	for _, value := range r.Header.Values("Access-Control-Request-Headers") {
		for _, part := range strings.Split(value, ",") {
			name := strings.ToLower(strings.Trim(part, " \t"))
			if seen[name] {
				return "", false
			}
			allowed := false
			for _, header := range allowedHeaders {
				if name == header {
					allowed = true
					break
				}
			}
			if !allowed {
				return "", false
			}
			seen[name] = true
		}
	}
	return method[0], true
}
