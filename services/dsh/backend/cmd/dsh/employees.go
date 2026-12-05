package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"net/http"
	"os"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/employees"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

func verifyConfiguredEmployeeStorage(ctx context.Context, db *sql.DB, schema string) error {
	if os.Getenv("DSH_ENABLE_ISOLATED_EMPLOYEES") != "true" {
		return nil
	}
	if err := employees.VerifyRuntime(ctx, db, schema); err != nil {
		return fmt.Errorf("DSH employee directory cannot start: %w", err)
	}
	return nil
}

func isolatedEmployeeHandler(ctx context.Context, db *sql.DB, schema, listen string, existing http.Handler, origins map[string]bool) (http.Handler, error) {
	if os.Getenv("DSH_ENABLE_ISOLATED_EMPLOYEES") != "true" {
		return existing, nil
	}
	// Use the same verified DSH transport as protected Store availability.
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		!ownerschema.Isolated(schema) || !isolatedAvailabilityTransport(listen, os.Getenv) {
		return nil, errors.New("employee directory requires isolated DSH schema and verified transport")
	}
	identity, err := identityaccess.NewIdentitySessionHTTP(os.Getenv("DSH_IDENTITY_VERIFIER_URL"))
	if err != nil {
		return nil, err
	}
	handler, err := employees.NewHandler(ctx, db, schema, identity)
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	private := browseraccess.Private(handler, origins)
	mux.Handle("/v1/operators/employees", private)
	mux.Handle("/v1/operators/employees/", private)
	mux.Handle("/v1/stores/{storeID}/employees", private)
	mux.Handle("/v1/stores/{storeID}/employees/{id}", private)
	mux.Handle("/v1/stores/{storeID}/employees/{id}/registration-audit", private)
	mux.Handle("/v1/stores/{storeID}/employees/{id}/profile-changes", private)
	mux.Handle("/", existing)
	return mux, nil
}
