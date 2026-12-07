package customerfavorites

import (
	"database/sql"
	"net/http"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestFavoriteStoreRequiresCurrentCustomer(t *testing.T) {
	scope, err := customeraccess.New(&sql.DB{}, "dsh_test_favorite", &testfixture.CustomerSession{})
	if err != nil {
		t.Fatal(err)
	}
	h, err := customeraccess.MountRoutes(http.NewServeMux(), Routes(scope))
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name, method, suffix, actor, body string
		status                            int
		code                              string
	}{
		{"anonymous-list", "GET", "", "", "", 401, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
		{"anonymous-write", "PUT", "/store-a", "", `{"favorite":true}`, 401, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
		{"foreign-role", "GET", "/store-a", "merchant-a", "", 403, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
		{"actor-selector", "GET", "?actorId=customer-b", "customer-a", "", 400, "INVALID_REQUEST"},
		{"duplicate-cursor", "GET", "?after=store-a&after=store-b", "customer-a", "", 400, "INVALID_REQUEST"},
		{"invalid-cursor", "GET", "?after=invalid!", "customer-a", "", 400, "INVALID_REQUEST"},
		{"invalid-store", "GET", "/invalid!", "customer-a", "", 400, "INVALID_REQUEST"},
		{"item-query", "GET", "/store-a?actorId=customer-b", "customer-a", "", 400, "INVALID_REQUEST"},
		{"read-body", "GET", "", "customer-a", `{}`, 400, "INVALID_REQUEST"},
		{"duplicate-command", "PUT", "/store-a", "customer-a", `{"favorite":true,"favorite":false}`, 400, "INVALID_REQUEST"},
		{"foreign-actor-command", "PUT", "/store-a", "customer-a", `{"favorite":true,"actorId":"customer-b"}`, 400, "INVALID_REQUEST"},
		{"null-command", "PUT", "/store-a", "customer-a", `{"favorite":null}`, 400, "INVALID_REQUEST"},
		{"missing-command", "PUT", "/store-a", "customer-a", `{}`, 400, "INVALID_REQUEST"},
		{"trailing-command", "PUT", "/store-a", "customer-a", `{"favorite":true}{}`, 400, "INVALID_REQUEST"},
	} {
		t.Run(c.name, func(t *testing.T) {
			testfixture.FavoriteCall(t, h, c.method, c.suffix, c.actor, c.body, c.status, c.code)
		})
	}
	t.Run("identity-unavailable", func(t *testing.T) {
		fault := &testfixture.CustomerIdentityFailure{Delegate: &testfixture.CustomerSession{}, FailAt: 1}
		scope, err := customeraccess.New(&sql.DB{}, "dsh_test_favorite", fault)
		if err != nil {
			t.Fatal(err)
		}
		handler, err := customeraccess.MountRoutes(http.NewServeMux(), Routes(scope))
		if err != nil {
			t.Fatal(err)
		}
		testfixture.FavoriteCall(t, handler, "GET", "", "customer-a", "", 503, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE")
		if fault.Calls != 1 {
			t.Fatalf("unexpected Identity verification count: %d", fault.Calls)
		}
	})
}
