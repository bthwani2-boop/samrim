package storeavailability

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"

	"github.com/lib/pq"
)

// PostgresStoreGrants reads the existing DSH Store and service-city authority.
// This first bounded stage permits a currently verified Store owner only:
// delegated grants have not been implemented and are deliberately denied.
type PostgresStoreGrants struct {
	db     *sql.DB
	schema string
}

func NewPostgresStoreGrants(db *sql.DB, schema string) (*PostgresStoreGrants, error) {
	if db == nil || !ownerschema.Valid(schema) {
		return nil, ErrInvalidChange
	}
	return &PostgresStoreGrants{db: db, schema: schema}, nil
}

func (g *PostgresStoreGrants) RequireStoreAction(ctx context.Context, actorID, storeID, action string) error {
	if !identityaccess.ValidActorID(actorID) || strings.TrimSpace(storeID) == "" || action != "store_operations" {
		return ErrForbidden
	}
	var ownerID string
	err := g.db.QueryRowContext(ctx, "SELECT owner_actor_id FROM "+pq.QuoteIdentifier(g.schema)+".stores WHERE id=$1", storeID).Scan(&ownerID)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrForbidden
	}
	if err != nil {
		return err
	}
	if !identityaccess.ValidActorID(ownerID) || ownerID != actorID {
		return ErrForbidden
	}
	return nil
}

// StoreTimezone is DSH's current canonical service-city timezone, not a
// Merchant-controlled body parameter or a stored fallback in the app.
func (g *PostgresStoreGrants) StoreTimezone(ctx context.Context, storeID string) (string, error) {
	if strings.TrimSpace(storeID) == "" {
		return "", ErrStoreMissing
	}
	return readStoreTimezone(ctx, g.db.QueryRowContext, g.schema, storeID)
}

func readStoreTimezone(ctx context.Context, queryRow func(context.Context, string, ...any) *sql.Row, schema, storeID string) (string, error) {
	var timezone sql.NullString
	query := `SELECT c.timezone_name
		FROM ` + pq.QuoteIdentifier(schema) + `.stores AS s JOIN ` + pq.QuoteIdentifier(schema) + `.service_cities AS c ON c.id=s.city_id
		WHERE s.id=$1`
	err := queryRow(ctx, query, storeID).Scan(&timezone)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrStoreMissing
	}
	if err != nil {
		return "", err
	}
	if !timezone.Valid || strings.TrimSpace(timezone.String) == "" {
		return "", ErrInvalidTimezone
	}
	if _, err = loadStoreTimezone(timezone.String); err != nil {
		return "", ErrInvalidTimezone
	}
	return timezone.String, nil
}
