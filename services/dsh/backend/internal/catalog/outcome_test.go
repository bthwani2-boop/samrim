package catalog

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestCatalogInvalidRequestsNeverReportStoreRegistration(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	owner, err := New(catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, db, "dsh_test_catalog_contract")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	draft, e := NewMerchantCatalogDraftHandler(owner)
	if e != nil {
		t.Fatal(e)
	}
	edit, e := NewMerchantCatalogEditHandler(owner)
	if e != nil {
		t.Fatal(e)
	}
	shared, e := NewMerchantSharedOfferHandler(owner)
	if e != nil {
		t.Fatal(e)
	}
	imports, e := NewMerchantCatalogImportHandler(owner)
	if e != nil {
		t.Fatal(e)
	}
	read, e := NewMerchantCatalogHandler(owner)
	if e != nil {
		t.Fatal(e)
	}
	mux.Handle("POST /v1/stores/{storeID}/catalog", draft)
	mux.Handle("PATCH /v1/stores/{storeID}/catalog/{offerID}", edit)
	mux.Handle("POST /v1/stores/{storeID}/catalog/shared-offers", shared)
	mux.Handle("/v1/stores/{storeID}/catalog-imports/{runID}", imports)
	mux.Handle("GET /v1/stores/{storeID}/catalog", read)
	for _, tc := range []struct{ method, path, body string }{
		{"POST", "/v1/stores/store-a/catalog", `{}`},
		{"PATCH", "/v1/stores/store-a/catalog/offer-a", `{}`},
		{"POST", "/v1/stores/store-a/catalog/shared-offers", `{}`},
		{"PUT", "/v1/stores/store-a/catalog-imports/import-0001", `{}`},
		{"PATCH", "/v1/stores/store-a/catalog-imports/import-0001", `{}`},
		{"GET", "/v1/stores/store-a/catalog-imports/import-0001?offset=1&actor=other", ""},
		{"GET", "/v1/stores/store-a/catalog?status=invalid", ""},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		reply := httptest.NewRecorder()
		mux.ServeHTTP(reply, req)
		if reply.Code != 400 || strings.TrimSpace(reply.Body.String()) != `{"code":"INVALID_OPERATIONAL_CHANGE"}` {
			t.Fatalf("%s %s: %d %s", tc.method, tc.path, reply.Code, reply.Body.String())
		}
	}
}
