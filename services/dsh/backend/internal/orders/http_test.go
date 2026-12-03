package orders

import (
	"context"
	"database/sql"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

func TestOrderReadQueryAdmission(t *testing.T) {
	order := "/v1/stores/store-a/orders/order-" + strings.Repeat("0", 32) + "/preparation"
	for _, route := range []struct {
		name, pattern, path string
		handler             http.Handler
	}{
		{"preparation", PreparationPath, order, NewPreparationHandler(nil, "dsh_test_proof", nil)},
		{"customer", CustomerDirectoryPath, CustomerDirectoryPath, NewCustomerDirectoryHandler(nil, "dsh_test_proof", nil)},
		{"merchant", MerchantDirectoryPath, "/v1/stores/store-a/orders", NewMerchantDirectoryHandler(nil, "dsh_test_proof", nil)},
	} {
		t.Run(route.name, func(t *testing.T) {
			mux := http.NewServeMux()
			mux.Handle(route.pattern, route.handler)
			for _, suffix := range []string{"?", "?unexpected=1", "?after=", "?after=bad&after=bad"} {
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, route.path+suffix, nil))
				if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "INVALID_REQUEST") {
					t.Errorf("%s: got %d %s; want INVALID_REQUEST", suffix, w.Code, w.Body.String())
				}
			}
		})
	}
}

type orderIdentity func(context.Context, string) (identityaccess.VerifiedActor, error)

func (f orderIdentity) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	return f(ctx, token)
}

func TestOrderReadMissingOwnerConfiguration(t *testing.T) {
	order := "/v1/stores/store-a/orders/order-" + strings.Repeat("0", 32) + "/preparation"
	for _, route := range []struct {
		name, pattern, path string
		newHandler          func(*sql.DB, string, sessionResolver) http.Handler
		role                identityaccess.ActorRole
	}{
		{"preparation", PreparationPath, order, NewPreparationHandler, identityaccess.CustomerRole},
		{"customer", CustomerDirectoryPath, CustomerDirectoryPath, NewCustomerDirectoryHandler, identityaccess.CustomerRole},
		{"merchant", MerchantDirectoryPath, "/v1/stores/store-a/orders", NewMerchantDirectoryHandler, identityaccess.MerchantRole},
	} {
		t.Run(route.name, func(t *testing.T) {
			calls := 0
			identity := orderIdentity(func(context.Context, string) (identityaccess.VerifiedActor, error) {
				calls++
				return identityaccess.VerifiedActor{Subject: "actor-a", Role: route.role}, nil
			})
			for _, tc := range []struct {
				name     string
				db       *sql.DB
				schema   string
				identity sessionResolver
			}{
				{"missing-db", nil, "dsh_test_proof", identity},
				{"missing-identity", new(sql.DB), "dsh_test_proof", nil},
				{"unadmitted-schema", new(sql.DB), "dsh", identity},
			} {
				t.Run(tc.name, func(t *testing.T) {
					mux := http.NewServeMux()
					mux.Handle(route.pattern, route.newHandler(tc.db, tc.schema, tc.identity))
					r := httptest.NewRequest(http.MethodGet, route.path, nil)
					r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(make([]byte, 32)))
					w := httptest.NewRecorder()
					mux.ServeHTTP(w, r)
					if w.Code != 503 || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), "OWNER_UNAVAILABLE") || calls != 0 {
						t.Fatalf("got %d %s, identity calls %d", w.Code, w.Body.String(), calls)
					}
				})
			}
		})
	}
}
