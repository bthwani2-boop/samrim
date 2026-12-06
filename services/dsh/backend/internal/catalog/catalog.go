package catalog

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"strings"
	"unicode"
	"unicode/utf8"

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

// One authored catalog text domain. Merchant draft entry may normalize
// surrounding whitespace before admission; shared catalog commands are exact.
func catalogText(value string, limit int) bool {
	return value != "" && utf8.ValidString(value) && utf8.RuneCountInString(value) <= limit &&
		strings.TrimSpace(value) == value && !strings.ContainsFunc(value, unicode.IsControl)
}

// All catalog creation paths allocate the same opaque 128-bit suffix.
// The domain-specific ID prefixes and historical operation hashes stay intact.
func catalogCreationSuffix() (string, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", storeaccess.ErrStoreOwnerUnavailable
	}
	return hex.EncodeToString(random[:]), nil
}
