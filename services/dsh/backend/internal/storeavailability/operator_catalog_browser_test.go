package storeavailability

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

// Keep the test verifier independent of the HTTP route selection. A grant
// issued for one operation cannot authorize any of the other five operations.
type catalogBrowserIdentity struct {
	expected    string
	role        ActorRole
	allowed     bool
	calls       int
	nativeCalls int
}

func (i *catalogBrowserIdentity) ResolveCurrentSession(context.Context, string) (VerifiedActor, error) {
	i.nativeCalls++
	return VerifiedActor{}, ErrUnauthorized
}
func (i *catalogBrowserIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	i.nativeCalls++
	return ErrForbidden
}
func (i *catalogBrowserIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, operation string) (VerifiedActor, error) {
	i.calls++
	if operation != i.expected || token != base64.RawURLEncoding.EncodeToString(make([]byte, 68)) {
		return VerifiedActor{}, ErrUnauthorized
	}
	if !i.allowed {
		return VerifiedActor{}, ErrForbidden
	}
	return VerifiedActor{Subject: "operator-catalog", Role: i.role}, nil
}
func catalogBrowserMux(identity IdentitySessions, grants *PostgresStoreGrants) http.Handler {
	mux := http.NewServeMux()
	v := NewOperatorCatalogVerticalsHandler(identity, grants)
	mux.Handle("GET /v1/operators/verticals", v)
	mux.Handle("PUT /v1/operators/verticals/{verticalID}", v)
	c := NewOperatorCatalogCategoriesHandler(identity, grants)
	mux.Handle("GET /v1/operators/verticals/{verticalID}/categories", c)
	mux.Handle("PUT /v1/operators/verticals/{verticalID}/categories/{categoryID}", c)
	s := NewOperatorSharedCatalogHandler(identity, grants)
	mux.Handle("GET /v1/operators/verticals/{verticalID}/shared-products", s)
	mux.Handle("POST /v1/operators/verticals/{verticalID}/shared-products", s)
	return browseraccess.PrivateMux(mux, map[string]bool{"http://localhost:13000": true})
}
func TestOperatorCatalogDirectGrantRoutes(t *testing.T) {
	const root = "/v1/operators/verticals"
	operations := []struct{ method, path, body, operation string }{
		{"GET", root, "", "listOperatorCatalogVerticals"},
		{"PUT", root + "/food", verticalCommand("catalog-vertical", 0, true), "changeOperatorCatalogVertical"},
		{"GET", root + "/food/categories", "", "listOperatorCatalogCategories"},
		{"PUT", root + "/food/categories/root", categoryBody("catalog-category", 0, "null", true), "changeOperatorCatalogCategory"},
		{"GET", root + "/food/shared-products", "", "listOperatorSharedCatalogProducts"},
		{"POST", root + "/food/shared-products", `{"operationId":"catalog-shared","name":"Product","reason":"review"}`, "createOperatorSharedCatalogDraft"},
	}
	grant := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	const origin = "http://localhost:13000"
	for _, operation := range operations {
		t.Run(operation.operation, func(t *testing.T) {
			identity := &catalogBrowserIdentity{expected: operation.operation, role: OperatorRole, allowed: true}
			handler := catalogBrowserMux(identity, nil)
			send := func(method, token, requestOrigin string, cookie bool) *httptest.ResponseRecorder {
				body := operation.body
				if method == "OPTIONS" {
					body = ""
				}
				r := httptest.NewRequest(method, operation.path, strings.NewReader(body))
				r.Header.Set("Origin", requestOrigin)
				if method == "OPTIONS" {
					r.Header.Set("Access-Control-Request-Method", operation.method)
					r.Header.Set("Access-Control-Request-Headers", "authorization")
				} else {
					r.Header.Set("Authorization", "Bearer "+token)
					if body != "" {
						r.Header.Set("Content-Type", "application/json")
					}
					if cookie {
						r.Header.Set("Cookie", "synthetic=1")
					}
				}
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, r)
				return w
			}
			if w := send("OPTIONS", "", origin, false); w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != origin {
				t.Fatal("exact preflight", w.Code)
			}
			// With no database, successful authorization reaches only the
			// owner-unavailable decision; it may not fabricate a result.
			if w := send(operation.method, grant, origin, false); w.Code != 503 || identity.calls == 0 || identity.nativeCalls != 0 {
				t.Fatalf("grant did not reach canonical owner: %d %s calls=%d native=%d", w.Code, w.Body.String(), identity.calls, identity.nativeCalls)
			}
			identity.allowed = false
			if w := send(operation.method, grant, origin, false); w.Code != 403 {
				t.Fatal("revoked", w.Code)
			}
			identity.allowed = true
			identity.role = MerchantRole
			if w := send(operation.method, grant, origin, false); w.Code != 403 {
				t.Fatal("foreign role", w.Code)
			}
			identity.role = OperatorRole
			for _, alternate := range operations {
				if alternate.operation == operation.operation {
					continue
				}
				identity.expected = alternate.operation
				if w := send(operation.method, grant, origin, false); w.Code != 401 {
					t.Fatal("cross-operation", alternate.operation, w.Code)
				}
			}
			calls := identity.calls
			if w := send(operation.method, testfixture.Bearer("native"), origin, false); w.Code != 403 {
				t.Fatal("native bearer from browser", w.Code)
			}
			if w := send(operation.method, grant, "http://foreign.localhost:13000", false); w.Code != 403 {
				t.Fatal("foreign origin", w.Code)
			}
			if w := send(operation.method, grant, origin, true); w.Code != 403 {
				t.Fatal("cookie", w.Code)
			}
			if identity.calls != calls || identity.nativeCalls != 0 {
				t.Fatal("rejected request reached Identity")
			}
		})
	}
}
