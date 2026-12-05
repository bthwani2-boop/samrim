package main

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMerchantStandingMountAdmission(t *testing.T) {
	fallback := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "false")
	handler, err := isolatedMerchantStandingHandler(nil, "dsh", ":8080", fallback, nil)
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
			h, err := isolatedMerchantStandingHandler(db, tc.schema, tc.listen, fallback, map[string]bool{browser: true})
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
