package main

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"os"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/catalog"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/stores"
)

const isolatedDSHVerifierURL = "https://identity:3343"

// isolatedStoreHandler is the sole Store, catalog and city-policy composition.
// Neither opt-in enables the other capability or bypasses its isolation gate.
func isolatedStoreHandler(db *sql.DB, schema, listen string, public http.Handler, origins map[string]bool) (http.Handler, error) {
	availability := os.Getenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY") == "true"
	merchant := os.Getenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING") == "true"
	if !availability && !merchant {
		return public, nil
	}
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || !ownerschema.Isolated(schema) {
		return nil, fmt.Errorf("protected Store operations require a dedicated dsh_test_* database schema")
	}
	if merchant && (os.Getenv("BTHWANI_ISOLATED_CONTAINER_MODE") != "true" || listen != "0.0.0.0:8080" || os.Getenv("DSH_IDENTITY_VERIFIER_URL") != isolatedDSHVerifierURL) {
		return nil, fmt.Errorf("Merchant standing requires an isolated Docker schema and trusted Identity TLS")
	}
	if availability {
		if !isolatedAvailabilityTransport(listen, os.Getenv) {
			return nil, fmt.Errorf("isolated Store availability requires explicit loopback or the verified isolated container transport")
		}
		if listen == "0.0.0.0:8080" {
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			if err := verifyAvailabilityContainerDatabase(ctx, db, schema); err != nil {
				return nil, err
			}
		}
	}
	identity, err := identityaccess.NewIdentitySessionHTTP(os.Getenv("DSH_IDENTITY_VERIFIER_URL"))
	if err != nil {
		return nil, fmt.Errorf("current Identity verifier is required: %w", err)
	}
	return composeStoreRoutes(db, schema, identity, public, origins, availability, merchant)
}

// Compose the admitted capabilities with one Store repository, one policy
// source and a single native method-qualified route table.
func composeStoreRoutes(db *sql.DB, schema string, identity identityaccess.Sessions, public http.Handler, origins map[string]bool, availability, merchant bool) (http.Handler, error) {
	if !availability && !merchant {
		return public, nil
	}
	repository, err := stores.NewPostgresRepository(db, schema)
	if err != nil {
		return nil, err
	}
	policySource, err := policies.NewPostgresPolicySource(db, schema)
	if err != nil {
		return nil, err
	}
	routes := http.NewServeMux()
	routes.Handle("GET /v1/stores/mine", stores.NewMerchantStandingHandler(identity, repository))
	var privatePrefixes []string
	if availability {
		service, err := stores.NewAvailabilityService(identity, repository, policySource, repository)
		if err != nil {
			return nil, err
		}
		if _, err := stores.MountAvailabilityRoutes(routes, service); err != nil {
			return nil, err
		}
		if _, err := policies.MountCityPolicyRoutes(routes, identity, policySource, policySource); err != nil {
			return nil, err
		}
		routes.Handle("GET /v1/operators/stores/{storeID}/financial-standing", stores.NewOperatorFinancialStandingHandler(identity, repository))
		privatePrefixes = []string{"/v1/stores/", "/v1/operators/cities/"}
	}
	if merchant {
		registrar, err := stores.NewLifecycle(identity, repository)
		if err != nil {
			return nil, err
		}
		catalogOwner, err := catalog.New(identity, db, schema)
		if err != nil {
			return nil, err
		}
		// Identity verifies the Merchant, and DSH is the only Store writer.
		// Every registration still checks an explicitly enabled city/relation policy
		// within the same owner SQL transaction as the new unpublished Store.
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
		routes.Handle("GET /v1/operators/cities/{cityID}/store-publication-review/{relation}", stores.NewOperatorPublicationReviewHandler(identity, repository))
		if _, err := policies.MountStoreRegistrationPolicyRoutes(routes, identity, policySource); err != nil {
			return nil, err
		}
	}
	return browseraccess.PrivateMux(routes, origins, public, privatePrefixes...), nil
}
