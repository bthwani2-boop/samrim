package catalog

import (
	"database/sql"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

// Catalog owns private merchant offers, stock, imports, shared products,
// verticals and taxonomy using one DSH database and current Identity boundary.
type Catalog struct {
	identity identityaccess.Sessions
	db       *sql.DB
	schema   string
}

func New(identity identityaccess.Sessions, db *sql.DB, schema string) (*Catalog, error) {
	service := &Catalog{identity: identity, db: db, schema: schema}
	if !service.configured() {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	return service, nil
}

func (c *Catalog) configured() bool {
	return c != nil && c.identity != nil && c.db != nil && ownerschema.Valid(c.schema)
}
