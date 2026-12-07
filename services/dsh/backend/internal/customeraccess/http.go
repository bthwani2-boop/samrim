package customeraccess

import (
	"context"
	"errors"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

type Route struct {
	Method    string
	Path      string
	Operation string
	Handler   http.HandlerFunc
}

// MountRoutes registers the original native domain routes through one common
// method and grant boundary, without introducing a second dispatch engine.
func MountRoutes(mux *http.ServeMux, groups ...[]Route) (http.Handler, error) {
	if mux == nil {
		return nil, errors.New("Customer access requires a native router")
	}
	methods := make(map[string]string)
	for _, routes := range groups {
		for _, route := range routes {
			if methods[route.Path] != "" {
				methods[route.Path] += ", "
			}
			methods[route.Path] += route.Method
		}
	}
	for _, routes := range groups {
		for _, route := range routes {
			mux.HandleFunc(route.Method+" "+route.Path, customerRequest(route.Method, methods[route.Path], route.Operation, route.Handler))
		}
	}
	return mux, nil
}

type browserCustomerContext struct{}
type browserCustomerCredential struct {
	operation string
	token     string
}
type browserCustomerResolver interface {
	ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
}

func customerRequest(method, allowed string, operation string, handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != method {
			w.Header().Set("Allow", allowed)
			jsonwire.WriteJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"}, jsonwire.PlainErrorResponse)
			return
		}
		// Public IDs and operation IDs use unreserved ASCII. Reject encoded
		// aliases before resolving an actor or entering any owner transaction.
		if r.URL.RawPath != "" || (method == http.MethodGet && !jsonwire.ReadEmpty(r)) {
			jsonwire.WriteJSON(w, http.StatusBadRequest, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
			return
		}
		if token, ok := identityaccess.BrowserOwnerGrant(r.Header); ok {
			ctx := context.WithValue(r.Context(), browserCustomerContext{}, browserCustomerCredential{operation, token})
			r = r.WithContext(ctx)
		}
		handler(w, r)
	}
}
func Credential(r *http.Request) string {
	if grant, ok := r.Context().Value(browserCustomerContext{}).(browserCustomerCredential); ok {
		return grant.token
	}
	token, _ := identityaccess.Bearer(r.Header)
	return token
}
