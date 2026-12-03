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
	handler, err := isolatedMerchantStandingHandler(nil, "dsh", ":8080", fallback)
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
			h, err := isolatedMerchantStandingHandler(db, tc.schema, tc.listen, fallback)
			if !tc.allow {
				if h != nil || err == nil {
					t.Fatal("unsafe Merchant configuration admitted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, path := range []string{"/v1/stores/mine", "/v1/stores/store-a/profile", "/v1/stores/store-a/catalog", "/v1/stores/store-a/catalog/shared-variants"} {
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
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
			h.ServeHTTP(rec, httptest.NewRequest("GET", "/health", nil))
			if rec.Code != http.StatusTeapot {
				t.Fatal("Merchant mount swallowed public route")
			}
		})
	}
}
