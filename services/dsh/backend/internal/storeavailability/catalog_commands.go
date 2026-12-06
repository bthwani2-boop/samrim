package storeavailability

import (
	"database/sql"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

// CatalogCommands owns Merchant offer creation, editing, shared variant attachment
// and imports. It shares the DSH database, not the Store registration service.
type CatalogCommands struct {
	identity IdentitySessions
	db       *sql.DB
	schema   string
}

func NewCatalogCommands(identity IdentitySessions, db *sql.DB, schema string) (*CatalogCommands, error) {
	if identity == nil || db == nil || !ownerschema.Valid(schema) {
		return nil, ErrStoreOwnerUnavailable
	}
	return &CatalogCommands{identity: identity, db: db, schema: schema}, nil
}
