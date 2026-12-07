package main

import (
	"database/sql"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/catalog"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/stores"
)

// mountStoreRoutes registers only explicitly enabled Store capabilities.
func mountStoreRoutes(routes *http.ServeMux, db *sql.DB, schema string, identity identityaccess.Sessions, availability, merchant bool) error {
	if !availability && !merchant {
		return nil
	}
	repository, err := stores.NewPostgresRepository(db, schema)
	if err != nil {
		return err
	}
	policySource, err := policies.NewPostgresPolicySource(db, schema)
	if err != nil {
		return err
	}
	routes.Handle("GET /v1/stores/mine", stores.NewMerchantStandingHandler(identity, repository))
	if availability {
		service, err := stores.NewAvailabilityService(identity, repository, policySource, repository)
		if err != nil {
			return err
		}
		if _, err := stores.MountAvailabilityRoutes(routes, service); err != nil {
			return err
		}
		if _, err := policies.MountCityPolicyRoutes(routes, identity, policySource, policySource); err != nil {
			return err
		}
		routes.Handle("GET /v1/operators/stores/{storeID}/financial-standing", stores.NewOperatorFinancialStandingHandler(identity, repository))
	}
	if merchant {
		registrar, err := stores.NewLifecycle(identity, repository)
		if err != nil {
			return err
		}
		catalogOwner, err := catalog.New(identity, db, schema)
		if err != nil {
			return err
		}
		// Identity verifies the Merchant, and DSH is the only Store writer.
		// Every registration still checks an explicitly enabled city/relation policy
		// within the same owner SQL transaction as the new unpublished Store.
		profile := stores.NewMerchantStoreProfileHandler(registrar)
		routes.Handle("GET /v1/stores/{storeID}/profile", profile)
		routes.Handle("PATCH /v1/stores/{storeID}/profile", profile)
		catalogHandler, err := catalog.NewMerchantCatalogHandler(catalogOwner)
		if err != nil {
			return err
		}
		routes.Handle("GET /v1/stores/{storeID}/catalog", catalogHandler)
		sharedVariants, err := catalog.NewMerchantSharedCatalogHandler(catalogOwner)
		if err != nil {
			return err
		}
		routes.Handle("GET /v1/stores/{storeID}/catalog/shared-variants", sharedVariants)
		sharedOffer, err := catalog.NewMerchantSharedOfferHandler(catalogOwner)
		if err != nil {
			return err
		}
		routes.Handle("POST /v1/stores/{storeID}/catalog/shared-offers", sharedOffer)
		inventory, err := catalog.NewMerchantInventorySummaryHandler(catalogOwner)
		if err != nil {
			return err
		}
		routes.Handle("GET /v1/stores/{storeID}/inventory-summary", inventory)
		history, err := catalog.NewMerchantCatalogDraftHistoryHandler(catalogOwner)
		if err != nil {
			return err
		}
		routes.Handle("GET /v1/stores/{storeID}/catalog/{offerID}/draft-history", history)
		draft, err := catalog.NewMerchantCatalogDraftHandler(catalogOwner)
		if err != nil {
			return err
		}
		routes.Handle("POST /v1/stores/{storeID}/catalog", draft)
		edit, err := catalog.NewMerchantCatalogEditHandler(catalogOwner)
		if err != nil {
			return err
		}
		routes.Handle("PATCH /v1/stores/{storeID}/catalog/{offerID}", edit)
		importer, err := catalog.NewMerchantCatalogImportHandler(catalogOwner)
		if err != nil {
			return err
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
			return err
		}
	}
	return nil
}
