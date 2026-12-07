package main

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

func TestMerchantStandingMountAdmission(t *testing.T) {
	disableOwnerCapabilities(t)
	fallback := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "false")
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "false")
	handler, err := isolatedOwnerHandler(t.Context(), nil, "dsh", ":8080", fallback, nil)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest("GET", "/v1/stores/mine", nil))
	if rec.Code != http.StatusTeapot {
		t.Fatal("disabled Merchant mount did not preserve fallback")
	}
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "true")
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, tc := range []struct {
		name, mode, container, schema, listen, origin string
		allow                                         bool
	}{
		{"admitted", "true", "true", "dsh_test_abc", "0.0.0.0:8080", isolatedDSHVerifierURL, true},
		{"protected schema", "true", "true", "dsh", "0.0.0.0:8080", isolatedDSHVerifierURL, false},
		{"empty schema suffix", "true", "true", "dsh_test_", "0.0.0.0:8080", isolatedDSHVerifierURL, false},
		{"wildcard without host", "true", "true", "dsh_test_abc", ":8080", isolatedDSHVerifierURL, false},
		{"wrong port", "true", "true", "dsh_test_abc", "0.0.0.0:9090", isolatedDSHVerifierURL, false},
		{"no isolation", "false", "true", "dsh_test_abc", "0.0.0.0:8080", isolatedDSHVerifierURL, false},
		{"no container admission", "true", "false", "dsh_test_abc", "0.0.0.0:8080", isolatedDSHVerifierURL, false},
		{"untrusted peer", "true", "true", "dsh_test_abc", "0.0.0.0:8080", "http://identity:3302", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("BTHWANI_ISOLATED_TEST_MODE", tc.mode)
			t.Setenv("BTHWANI_ISOLATED_CONTAINER_MODE", tc.container)
			t.Setenv("DSH_IDENTITY_VERIFIER_URL", tc.origin)
			const browser = "http://localhost:8082"
			h, err := isolatedOwnerHandler(t.Context(), db, tc.schema, tc.listen, fallback, map[string]bool{browser: true})
			if !tc.allow {
				if h != nil || err == nil {
					t.Fatal("unsafe Merchant configuration admitted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, route := range []struct{ method, path string }{
				{"GET", "/v1/stores/mine"},
				{"PATCH", "/v1/stores/store-a/profile"},
				{"GET", "/v1/stores/store-a/catalog"},
				{"POST", "/v1/stores/store-a/catalog"},
				{"GET", "/v1/stores/store-a/catalog/shared-variants"},
				{"POST", "/v1/stores/store-a/catalog/shared-offers"},
				{"PATCH", "/v1/stores/store-a/catalog/offer-a"},
				{"GET", "/v1/stores/store-a/catalog-imports/run-a"},
				{"PUT", "/v1/stores/store-a/catalog-imports/run-a"},
				{"PATCH", "/v1/stores/store-a/catalog-imports/run-a"},
				{"GET", "/v1/stores/registration-options"},
				{"POST", "/v1/stores"},
				{"PUT", "/v1/operators/verticals/food"},
				{"PUT", "/v1/operators/verticals/food/categories/root"},
				{"PATCH", "/v1/operators/cities/sanaa/store-registration-policy/DIRECT"},
			} {
				for _, origin := range []string{browser, "http://foreign.invalid"} {
					req := httptest.NewRequest(http.MethodOptions, route.path, nil)
					req.Header.Set("Origin", origin)
					req.Header.Set("Access-Control-Request-Method", route.method)
					req.Header.Set("Access-Control-Request-Headers", "authorization, content-type")
					rec := httptest.NewRecorder()
					h.ServeHTTP(rec, req)
					if origin == browser {
						if rec.Code != 204 || rec.Header().Get("Access-Control-Allow-Origin") != browser ||
							rec.Header().Get("Access-Control-Allow-Methods") != route.method ||
							rec.Header().Get("Access-Control-Allow-Credentials") != "" {
							t.Fatalf("preflight %s %s: %d %v", route.method, route.path, rec.Code, rec.Header())
						}
					} else if rec.Code != 403 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
						t.Fatalf("foreign preflight %s %s: %d %v", route.method, route.path, rec.Code, rec.Header())
					}
				}
			}
			for _, path := range []string{"/v1/stores/mine", "/v1/stores/store-a/profile", "/v1/stores/store-a/catalog", "/v1/stores/store-a/catalog/shared-variants"} {
				rec := httptest.NewRecorder()
				req := httptest.NewRequest("GET", path, nil)
				req.Header.Set("Origin", browser)
				h.ServeHTTP(rec, req)
				if rec.Header().Get("Access-Control-Allow-Origin") != browser || rec.Header().Get("Access-Control-Allow-Credentials") != "" {
					t.Fatal("owner denial lost its admitted browser envelope")
				}
				if rec.Code != 401 {
					t.Fatalf("%s status=%d want=401", path, rec.Code)
				}
			}
			mutation := httptest.NewRecorder()
			h.ServeHTTP(mutation, httptest.NewRequest("POST", "/v1/stores/store-a/catalog/shared-offers", nil))
			if mutation.Code != 401 {
				t.Fatalf("shared offer mount status=%d want=401", mutation.Code)
			}
			rec := httptest.NewRecorder()
			req := httptest.NewRequest("GET", "/health", nil)
			req.Header.Set("Origin", "http://foreign.invalid")
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusTeapot {
				t.Fatal("Merchant mount swallowed public route")
			}
		})
	}
}

func TestUnifiedStoreRouteMatrix(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	identity, err := identityaccess.NewIdentitySessionHTTP("http://127.0.0.1:1")
	if err != nil {
		t.Fatal(err)
	}
	const origin = "http://localhost:8082"
	public := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusTeapot) })
	for _, mode := range []struct {
		name                   string
		availability, merchant bool
	}{
		{"disabled", false, false}, {"availability only", true, false}, {"merchant only", false, true}, {"both", true, true},
	} {
		t.Run(mode.name, func(t *testing.T) {
			h, err := composeOwnerRoutes(t.Context(), db, "dsh_test_routes", identity, public, map[string]bool{origin: true}, ownerCapabilities{availability: mode.availability, merchant: mode.merchant})
			if err != nil {
				t.Fatal(err)
			}
			server := httptest.NewServer(h)
			defer server.Close()
			routes := []struct{ method, path, capability string }{
				{"GET", "/v1/stores/mine", "either"},
				{"GET", "/v1/stores/store-a/availability", "availability"}, {"PATCH", "/v1/stores/store-a/availability", "availability"},
				{"GET", "/v1/operators/stores/store-a/financial-standing", "availability"},
				{"GET", "/v1/operators/cities/sanaa/store-availability-policy", "availability"}, {"PATCH", "/v1/operators/cities/sanaa/store-availability-policy", "availability"},
				{"GET", "/v1/operators/cities/sanaa/store-availability-policy/history", "availability"},
				{"GET", "/v1/operators/cities/sanaa/delivery-policy", "availability"}, {"PATCH", "/v1/operators/cities/sanaa/delivery-policy", "availability"},
				{"POST", "/v1/operators/cities/sanaa/delivery-policy/preview", "availability"},
				{"GET", "/v1/operators/cities/sanaa/fulfillment-policy/DIRECT", "availability"}, {"PATCH", "/v1/operators/cities/sanaa/fulfillment-policy/DIRECT", "availability"},
				{"GET", "/v1/stores/store-a/profile", "merchant"}, {"PATCH", "/v1/stores/store-a/profile", "merchant"},
				{"GET", "/v1/stores/store-a/catalog", "merchant"}, {"POST", "/v1/stores/store-a/catalog", "merchant"},
				{"GET", "/v1/stores/store-a/catalog/shared-variants", "merchant"}, {"POST", "/v1/stores/store-a/catalog/shared-offers", "merchant"},
				{"GET", "/v1/stores/store-a/inventory-summary", "merchant"}, {"GET", "/v1/stores/store-a/catalog/offer-a/draft-history", "merchant"},
				{"PATCH", "/v1/stores/store-a/catalog/offer-a", "merchant"},
				{"GET", "/v1/stores/store-a/catalog-imports/import-0001", "merchant"}, {"PUT", "/v1/stores/store-a/catalog-imports/import-0001", "merchant"}, {"PATCH", "/v1/stores/store-a/catalog-imports/import-0001", "merchant"},
				{"GET", "/v1/stores/registration-options", "merchant"}, {"GET", "/v1/store-registration-receipts/register-0001", "merchant"}, {"POST", "/v1/stores", "merchant"},
				{"GET", "/v1/operators/verticals", "merchant"}, {"PUT", "/v1/operators/verticals/food", "merchant"},
				{"GET", "/v1/operators/verticals/food/categories", "merchant"}, {"PUT", "/v1/operators/verticals/food/categories/root", "merchant"},
				{"GET", "/v1/operators/verticals/food/shared-products", "merchant"}, {"POST", "/v1/operators/verticals/food/shared-products", "merchant"},
				{"GET", "/v1/operators/cities/sanaa/store-publication-review/DIRECT", "merchant"},
				{"GET", "/v1/operators/cities/sanaa/store-registration-policy/DIRECT", "merchant"}, {"PATCH", "/v1/operators/cities/sanaa/store-registration-policy/DIRECT", "merchant"},
				{"GET", "/v1/operators/cities/sanaa/store-registration-policy/DIRECT/history", "merchant"},
			}
			for _, route := range routes {
				enabled := route.capability == "either" && (mode.availability || mode.merchant) || route.capability == "availability" && mode.availability || route.capability == "merchant" && mode.merchant
				t.Run(route.method+" "+route.path, func(t *testing.T) {
					for _, browser := range []string{origin, "http://foreign.invalid", ""} {
						method := route.method
						if browser != "" {
							method = "OPTIONS"
						}
						req, err := http.NewRequest(method, server.URL+route.path, nil)
						if err != nil {
							t.Fatal(err)
						}
						if browser != "" {
							req.Header.Set("Origin", browser)
							req.Header.Set("Access-Control-Request-Method", route.method)
							req.Header.Set("Access-Control-Request-Headers", "authorization")
						}
						resp, err := server.Client().Do(req)
						if err != nil {
							t.Fatal(err)
						}
						resp.Body.Close()
						want := http.StatusTeapot
						if enabled {
							want = http.StatusUnauthorized
							if browser == origin {
								want = http.StatusNoContent
							} else if browser != "" {
								want = http.StatusForbidden
							}
						} else if mode.availability && (strings.HasPrefix(route.path, "/v1/stores/") || strings.HasPrefix(route.path, "/v1/operators/cities/")) {
							want = http.StatusNotFound
							if browser != "" {
								want = http.StatusForbidden
							}
						}
						if resp.StatusCode != want {
							t.Fatalf("mode=%s browser=%q: status=%d want=%d", mode.name, browser, resp.StatusCode, want)
						}
						if want == 204 && (resp.Header.Get("Access-Control-Allow-Origin") != origin || resp.Header.Get("Access-Control-Allow-Methods") != route.method) {
							t.Fatal("owner preflight mismatch")
						}
						if want != 204 && resp.Header.Get("Access-Control-Allow-Origin") != "" {
							t.Fatal("unadmitted origin received CORS grant")
						}
					}
				})
			}
			for _, path := range []string{"/health", "/v1/public/cities"} {
				r := httptest.NewRecorder()
				req := httptest.NewRequest("GET", path, nil)
				req.Header.Set("Origin", "http://foreign.invalid")
				h.ServeHTTP(r, req)
				if r.Code != 418 {
					t.Fatalf("public handler swallowed: %s %d", path, r.Code)
				}
			}
			if mode.availability || mode.merchant {
				r := httptest.NewRecorder()
				h.ServeHTTP(r, httptest.NewRequest("DELETE", "/v1/stores/mine", nil))
				if r.Code != 405 || r.Header().Get("Cache-Control") != "no-store" {
					t.Fatal("native unsupported method escaped owner")
				}
			}
		})
	}
}

func TestCombinedStoreStartupNeverBypassesEitherIsolationGate(t *testing.T) {
	disableOwnerCapabilities(t)
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "true")
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "true")
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	t.Setenv("BTHWANI_ISOLATED_CONTAINER_MODE", "true")
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", isolatedDSHVerifierURL)
	t.Setenv("DSH_DB_HOST", "postgres")
	t.Setenv("REF_POSTGRES_DB", "bthwani_dsh_dev")
	for _, tc := range []struct{ schema, listen string }{
		{"dsh", "0.0.0.0:8080"}, {"dsh_test_routes", "127.0.0.1:8080"}, {"dsh_test_routes", "0.0.0.0:8080"},
	} {
		h, err := isolatedOwnerHandler(t.Context(), nil, tc.schema, tc.listen, http.NotFoundHandler(), nil)
		if h != nil || err == nil {
			t.Fatalf("combined startup bypassed isolation: %s %s", tc.schema, tc.listen)
		}
	}
}
