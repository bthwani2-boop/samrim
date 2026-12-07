package main

import (
	"context"
	"database/sql"
	"fmt"
	"os"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/employees"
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
