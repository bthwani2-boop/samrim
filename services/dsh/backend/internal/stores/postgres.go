package stores

import (
	"database/sql"
	"errors"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

// PostgresRepository writes operational facts in the SAME DSH Store schema.
// It never persists the derived orderability enum and never modifies WLT.
type PostgresRepository struct {
	db     *sql.DB
	schema string
}

func NewPostgresRepository(db *sql.DB, schema string) (*PostgresRepository, error) {
	if db == nil || !ownerschema.Valid(schema) {
		return nil, storeaccess.ErrInvalidChange
	}
	return &PostgresRepository{db: db, schema: schema}, nil
}

func normalizePgError(err error) error {
	var pg *pq.Error
	if errors.As(err, &pg) && pg.Code == "40001" {
		return ErrVersionConflict
	}
	return err
}
