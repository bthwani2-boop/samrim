package main

import (
	"database/sql"
	"fmt"
	"net/http"
	"os"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/catalog"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/stores"
)

const isolatedDSHVerifierURL = "https://identity:3343"

func isolatedMerchantStandingHandler(db *sql.DB, schema, listen string, existing http.Handler, origins map[string]bool) (http.Handler, error) {
	if os.Getenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING") != "true" {
		return existing, nil
	}
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		os.Getenv("BTHWANI_ISOLATED_CONTAINER_MODE") != "true" ||
		!ownerschema.Isolated(schema) || listen != "0.0.0.0:8080" ||
		os.Getenv("DSH_IDENTITY_VERIFIER_URL") != isolatedDSHVerifierURL {
		return nil, fmt.Errorf("Merchant standing requires an isolated Docker schema and trusted Identity TLS")
	}
	identity, err := identityaccess.NewIdentitySessionHTTP(isolatedDSHVerifierURL)
	if err != nil {
		return nil, err
	}
	reader, err := stores.NewPostgresRepository(db, schema)
	if err != nil {
		return nil, err
	}
	registrar, err := stores.NewLifecycle(identity, reader)
	if err != nil {
		return nil, err
	}
	catalogOwner, err := catalog.New(identity, db, schema)
	if err != nil {
		return nil, err
	}
	routes := http.NewServeMux()
	// Identity verifies the Merchant, and DSH is the only Store writer.
	// Every registration still checks an explicitly enabled city/relation policy
	// within the same owner SQL transaction as the new unpublished Store.
	routes.Handle("GET /v1/stores/mine", stores.NewMerchantStandingHandler(identity, reader))
	profile := stores.NewMerchantStoreProfileHandler(registrar)
	routes.Handle("GET /v1/stores/{storeID}/profile", profile)
	routes.Handle("PATCH /v1/stores/{storeID}/profile", profile)
	catalogHandler, err := catalog.NewMerchantCatalogHandler(catalogOwner)
	if err != nil {
		return nil, err
	}
	routes.Handle("GET /v1/stores/{storeID}/catalog", catalogHandler)
	sharedVariants, err := catalog.NewMerchantSharedCatalogHandler(catalogOwner)
	if err != nil {
		return nil, err
	}
	routes.Handle("GET /v1/stores/{storeID}/catalog/shared-variants", sharedVariants)
	sharedOffer, err := catalog.NewMerchantSharedOfferHandler(catalogOwner)
	if err != nil {
		return nil, err
	}
	routes.Handle("POST /v1/stores/{storeID}/catalog/shared-offers", sharedOffer)
	inventory, err := catalog.NewMerchantInventorySummaryHandler(catalogOwner)
	if err != nil {
		return nil, err
	}
	routes.Handle("GET /v1/stores/{storeID}/inventory-summary", inventory)
	history, err := catalog.NewMerchantCatalogDraftHistoryHandler(catalogOwner)
	if err != nil {
		return nil, err
	}
	routes.Handle("GET /v1/stores/{storeID}/catalog/{offerID}/draft-history", history)
	draft, err := catalog.NewMerchantCatalogDraftHandler(catalogOwner)
	if err != nil {
		return nil, err
	}
	routes.Handle("POST /v1/stores/{storeID}/catalog", draft)
	edit, err := catalog.NewMerchantCatalogEditHandler(catalogOwner)
	if err != nil {
		return nil, err
	}
	routes.Handle("PATCH /v1/stores/{storeID}/catalog/{offerID}", edit)
	importer, err := catalog.NewMerchantCatalogImportHandler(catalogOwner)
	if err != nil {
		return nil, err
	}
	const importPath = "/v1/stores/{storeID}/catalog-imports/{runID}"
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodPatch} {
		routes.Handle(method+" "+importPath, importer)
	}
	routes.Handle(importPath, importer)
	registration := stores.NewMerchantRegistrationHandler(registrar)
	routes.Handle("GET /v1/stores/registration-options", registration)
	routes.Handle("GET /v1/store-registration-receipts/{operationID}", registration)
	routes.Handle("POST /v1/stores", registration)
	verticals := catalog.NewOperatorCatalogVerticalsHandler(catalogOwner)
	routes.Handle("GET /v1/operators/verticals", verticals)
	routes.Handle("PUT /v1/operators/verticals/{verticalID}", verticals)
	categories := catalog.NewOperatorCatalogCategoriesHandler(catalogOwner)
	routes.Handle("GET /v1/operators/verticals/{verticalID}/categories", categories)
	routes.Handle("PUT /v1/operators/verticals/{verticalID}/categories/{categoryID}", categories)
	sharedCatalog := catalog.NewOperatorSharedCatalogHandler(catalogOwner)
	routes.Handle("GET /v1/operators/verticals/{verticalID}/shared-products", sharedCatalog)
	routes.Handle("POST /v1/operators/verticals/{verticalID}/shared-products", sharedCatalog)
	routes.Handle("GET /v1/operators/cities/{cityID}/store-publication-review/{relation}", stores.NewOperatorPublicationReviewHandler(identity, reader))
	policySource, err := policies.NewPostgresPolicySource(db, schema)
	if err != nil {
		return nil, err
	}
	operatorRegistrationPolicy, err := policies.NewStoreRegistrationPolicyHandler(identity, policySource)
	if err != nil {
		return nil, err
	}
	const policyPath = "/v1/operators/cities/{cityID}/store-registration-policy/{relation}"
	routes.Handle("GET "+policyPath, operatorRegistrationPolicy)
	routes.Handle("PATCH "+policyPath, operatorRegistrationPolicy)
	routes.Handle("GET "+policyPath+"/history", operatorRegistrationPolicy)
	routes.Handle("/", existing)
	return browseraccess.PrivateMux(routes, origins), nil
}
