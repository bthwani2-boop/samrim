package customercart

import (
	"database/sql"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraddress"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customerfavorites"
)

// Exercise all real domain routes together against the existing integration fixture.
func mountCustomerRoutes(mux *http.ServeMux, db *sql.DB, schema string, identity customeraccess.Identity) (http.Handler, error) {
	scope, err := customeraccess.New(db, schema, identity)
	if err != nil {
		return nil, err
	}
	return customeraccess.MountRoutes(mux, Routes(scope), customeraddress.Routes(scope), customerfavorites.Routes(scope))
}
