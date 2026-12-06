package main

import (
	"database/sql"
	"fmt"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"net/http"
	"os"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeavailability"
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
	reader, err := storeavailability.NewPostgresStoreGrants(db, schema)
	if err != nil {
		return nil, err
	}
	registrar, err := storeavailability.NewMerchantStoreRegistrar(identity, reader)
	if err != nil {
		return nil, err
	}
	catalogCommands, err := storeavailability.NewCatalogCommands(identity, db, schema)
	if err != nil {
		return nil, err
	}
	routes := http.NewServeMux()
	// Identity verifies the Merchant, and DSH is the only Store writer.
	// Every registration still checks an explicitly enabled city/relation policy
	// within the same owner SQL transaction as the new unpublished Store.
	routes.Handle("GET /v1/stores/mine", storeavailability.NewMerchantStandingHandler(identity, reader))
	profile := storeavailability.NewMerchantStoreProfileHandler(registrar)
	routes.Handle("GET /v1/stores/{storeID}/profile", profile)
	routes.Handle("PATCH /v1/stores/{storeID}/profile", profile)
	catalog, err := storeavailability.NewMerchantCatalogHandler(identity, db, schema)
	if err != nil {
		return nil, err
	}
	routes.Handle("GET /v1/stores/{storeID}/catalog", catalog)
	sharedVariants, err := storeavailability.NewMerchantSharedCatalogHandler(identity, db, schema)
	if err != nil {
		return nil, err
	}
	routes.Handle("GET /v1/stores/{storeID}/catalog/shared-variants", sharedVariants)
	sharedOffer, err := storeavailability.NewMerchantSharedOfferHandler(catalogCommands)
	if err != nil {
		return nil, err
	}
	routes.Handle("POST /v1/stores/{storeID}/catalog/shared-offers", sharedOffer)
	inventory, err := storeavailability.NewMerchantInventorySummaryHandler(identity, db, schema)
	if err != nil {
		return nil, err
	}
	routes.Handle("GET /v1/stores/{storeID}/inventory-summary", inventory)
	history, err := storeavailability.NewMerchantCatalogDraftHistoryHandler(identity, db, schema)
	if err != nil {
		return nil, err
	}
	routes.Handle("GET /v1/stores/{storeID}/catalog/{offerID}/draft-history", history)
	draft, err := storeavailability.NewMerchantCatalogDraftHandler(catalogCommands)
	if err != nil {
		return nil, err
	}
	routes.Handle("POST /v1/stores/{storeID}/catalog", draft)
	edit, err := storeavailability.NewMerchantCatalogEditHandler(catalogCommands)
	if err != nil {
		return nil, err
	}
	routes.Handle("PATCH /v1/stores/{storeID}/catalog/{offerID}", edit)
	importer, err := storeavailability.NewMerchantCatalogImportHandler(catalogCommands)
	if err != nil {
		return nil, err
	}
	const importPath = "/v1/stores/{storeID}/catalog-imports/{runID}"
	for _, method := range []string{http.MethodGet, http.MethodPut, http.MethodPatch} {
		routes.Handle(method+" "+importPath, importer)
	}
	routes.Handle(importPath, importer)
	registration := storeavailability.NewMerchantRegistrationHandler(registrar)
	routes.Handle("GET /v1/stores/registration-options", registration)
	routes.Handle("GET /v1/store-registration-receipts/{operationID}", registration)
	routes.Handle("POST /v1/stores", registration)
	verticals := storeavailability.NewOperatorCatalogVerticalsHandler(identity, reader)
	routes.Handle("GET /v1/operators/verticals", verticals)
	routes.Handle("PUT /v1/operators/verticals/{verticalID}", verticals)
	categories := storeavailability.NewOperatorCatalogCategoriesHandler(identity, reader)
	routes.Handle("GET /v1/operators/verticals/{verticalID}/categories", categories)
	routes.Handle("PUT /v1/operators/verticals/{verticalID}/categories/{categoryID}", categories)
	sharedCatalog := storeavailability.NewOperatorSharedCatalogHandler(identity, reader)
	routes.Handle("GET /v1/operators/verticals/{verticalID}/shared-products", sharedCatalog)
	routes.Handle("POST /v1/operators/verticals/{verticalID}/shared-products", sharedCatalog)
	routes.Handle("GET /v1/operators/cities/{cityID}/store-publication-review/{relation}", storeavailability.NewOperatorPublicationReviewHandler(identity, reader))
	operatorRegistrationPolicy, err := storeavailability.NewStoreRegistrationPolicyHandler(registrar)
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
