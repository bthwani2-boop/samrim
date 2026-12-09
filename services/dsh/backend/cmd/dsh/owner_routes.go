package main

import (
	"context"
	"database/sql"
	"fmt"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/captainstanding"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraddress"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customercart"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customerfavorites"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/employees"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/notifications"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/orders"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

const isolatedDSHVerifierURL = "https://identity:3343"

type ownerCapabilities struct {
	availability, merchant, captain, interest, cart, employees bool
}

func configuredOwnerCapabilities() ownerCapabilities {
	return ownerCapabilities{
		availability: os.Getenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY") == "true",
		merchant:     os.Getenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING") == "true",
		captain:      os.Getenv("DSH_ENABLE_ISOLATED_CAPTAIN_STANDING") == "true",
		interest:     os.Getenv("DSH_ENABLE_ISOLATED_CAPTAIN_INTEREST") == "true",
		cart:         os.Getenv("DSH_ENABLE_ISOLATED_CUSTOMER_CART") == "true",
		employees:    os.Getenv("DSH_ENABLE_ISOLATED_EMPLOYEES") == "true",
	}
}

func (c ownerCapabilities) active() bool {
	return c.availability || c.merchant || c.captain || c.cart || c.employees
}

// All protected capabilities are admitted before a single shared Identity
// transport and a single serving route table are constructed. An opt-in is
// not authority to bypass another capability's existing isolation boundary.
func isolatedOwnerHandler(ctx context.Context, db *sql.DB, schema, listen string, public http.Handler, origins map[string]bool) (http.Handler, error) {
	c := configuredOwnerCapabilities()
	if !c.active() {
		return public, nil
	}
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || !ownerschema.Isolated(schema) {
		return nil, fmt.Errorf("protected DSH capabilities require an isolated dsh_test_* schema")
	}
	if c.merchant && (os.Getenv("BTHWANI_ISOLATED_CONTAINER_MODE") != "true" || listen != "0.0.0.0:8080" || os.Getenv("DSH_IDENTITY_VERIFIER_URL") != isolatedDSHVerifierURL) {
		return nil, fmt.Errorf("Merchant standing requires an isolated Docker schema and trusted Identity TLS")
	}
	if c.availability || c.cart || c.employees {
		if !isolatedAvailabilityTransport(listen, os.Getenv) {
			return nil, fmt.Errorf("protected DSH capabilities require explicit loopback or verified isolated container transport")
		}
	}
	if c.captain {
		host, _, err := net.SplitHostPort(listen)
		loopback := err == nil && (host == "127.0.0.1" || host == "::1")
		container := os.Getenv("BTHWANI_ISOLATED_CONTAINER_MODE") == "true" && listen == "0.0.0.0:8080" && os.Getenv("DSH_IDENTITY_VERIFIER_URL") == isolatedDSHVerifierURL
		if !loopback && !container {
			return nil, fmt.Errorf("Captain standing requires isolated DSH schema and verified transport")
		}
	}
	if c.availability && listen == "0.0.0.0:8080" {
		verification, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		if err := verifyAvailabilityContainerDatabase(verification, db, schema); err != nil {
			return nil, err
		}
	}
	identity, err := identityaccess.NewIdentitySessionHTTP(os.Getenv("DSH_IDENTITY_VERIFIER_URL"))
	if err != nil {
		return nil, err
	}
	return composeOwnerRoutes(ctx, db, schema, identity, public, origins, c)
}

func composeOwnerRoutes(ctx context.Context, db *sql.DB, schema string, identity *identityaccess.IdentitySessionHTTP, public http.Handler, origins map[string]bool, c ownerCapabilities) (http.Handler, error) {
	if !c.active() {
		return public, nil
	}
	if identity == nil {
		return nil, identityaccess.ErrIdentityUnavailable
	}
	routes := http.NewServeMux()
	var privatePrefixes []string
	if err := mountStoreRoutes(routes, db, schema, identity, c.availability, c.merchant); err != nil {
		return nil, fmt.Errorf("DSH protected Store capabilities cannot start: %w", err)
	}
	if c.availability || c.merchant {
		if err := mountMerchantFulfillmentRoutes(routes, db, schema, identity); err != nil {
			return nil, fmt.Errorf("DSH Merchant fulfillment routes cannot start: %w", err)
		}
	}
	if c.availability {
		stageTargets := orders.NewStageTargetHandler(db, schema, identity)
		routes.Handle("GET "+orders.StageTargetPath, stageTargets)
		routes.Handle("PATCH "+orders.StageTargetPath, orders.NewStageTargetApprovalHandler(db, schema, identity))
		routes.Handle(orders.StageTargetPath, stageTargets)
		privatePrefixes = append(privatePrefixes, "/v1/stores/", "/v1/operators/cities/", "/v1/operators/order-stage-targets/")
	}
	if c.captain {
		repo, err := captainstanding.NewPostgresRepository(db, schema)
		if err != nil {
			return nil, err
		}
		standing := captainstanding.NewHTTPHandler(captainstanding.NewService(identity, repo))
		for _, path := range []string{captainstanding.CaptainStandingPath, captainstanding.CaptainEligibilityPath, captainstanding.CaptainApplicationPath, captainstanding.OperatorCaptainsPath, "/v1/operators/captains/"} {
			routes.Handle(path, standing)
		}
		notificationStore, err := notifications.NewRepository(db, schema)
		if err != nil {
			return nil, err
		}
		inbox := notifications.NewHandler(identity, notificationStore)
		routes.Handle(notifications.InboxPath, inbox)
		routes.Handle(notifications.InboxPath+"/", inbox)
		pushDevices := notifications.NewPushDeviceHandler(identity, notificationStore)
		routes.Handle(notifications.PushDevicesPath+"/", pushDevices)
		if err := mountCaptainFulfillmentRoutes(routes, db, schema, identity); err != nil {
			return nil, fmt.Errorf("DSH Captain fulfillment routes cannot start: %w", err)
		}
		privatePrefixes = append(privatePrefixes, "/v1/captains/me/")
		if c.interest {
			interestRepo, err := captainstanding.NewPostgresInterestRepository(db, schema)
			if err != nil {
				return nil, err
			}
			interest := captainstanding.NewInterestHTTPHandler(captainstanding.NewInterestService(identity, interestRepo))
			for _, path := range []string{captainstanding.CaptainInterestPath, captainstanding.OperatorCaptainInterestPath, captainstanding.OperatorCaptainInterestPath + "/"} {
				routes.Handle(path, interest)
			}
		}
	}
	if c.cart {
		scope, err := customeraccess.New(db, schema, identity)
		if err != nil {
			return nil, fmt.Errorf("DSH Customer access cannot start: %w", err)
		}
		if _, err := customeraccess.MountRoutes(routes, customercart.Routes(scope), customeraddress.Routes(scope), customerfavorites.Routes(scope)); err != nil {
			return nil, fmt.Errorf("DSH Customer Cart cannot start: %w", err)
		}
		for _, route := range []struct {
			path    string
			handler http.Handler
		}{
			{orders.PreparationPath, orders.NewPreparationHandler(db, schema, identity)},
			{orders.CustomerDirectoryPath, orders.NewCustomerDirectoryHandler(db, schema, identity)},
			{orders.MerchantDirectoryPath, orders.NewMerchantDirectoryHandler(db, schema, identity)},
		} {
			routes.Handle("GET "+route.path, route.handler)
			routes.Handle(route.path, route.handler)
		}
		privatePrefixes = append(privatePrefixes, "/v1/customers/me/multi-store-checkouts/", "/v1/carts/", "/v1/customers/me/favorite-stores/", "/v1/addresses/")
	}
	if c.employees {
		if _, err := employees.MountRoutes(routes, ctx, db, schema, identity); err != nil {
			return nil, err
		}
		privatePrefixes = append(privatePrefixes, "/v1/operators/employees/")
	}
	return browseraccess.PrivateMux(routes, origins, public, privatePrefixes...), nil
}
