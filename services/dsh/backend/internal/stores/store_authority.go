package stores

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

func (g *PostgresRepository) RequireStoreAction(ctx context.Context, actorID, storeID, action string) error {
	if !identityaccess.ValidActorID(actorID) || strings.TrimSpace(storeID) == "" || action != "store_operations" {
		return identityaccess.ErrForbidden
	}
	var ownerID string
	err := g.db.QueryRowContext(ctx, "SELECT owner_actor_id FROM "+pq.QuoteIdentifier(g.schema)+".stores WHERE id=$1", storeID).Scan(&ownerID)
	if errors.Is(err, sql.ErrNoRows) {
		return identityaccess.ErrForbidden
	}
	if err != nil {
		return err
	}
	if !identityaccess.ValidActorID(ownerID) || ownerID != actorID {
		return identityaccess.ErrForbidden
	}
	return nil
}

// StoreTimezone is DSH's current canonical service-city timezone, not a
// Merchant-controlled body parameter or a stored fallback in the app.
func (g *PostgresRepository) StoreTimezone(ctx context.Context, storeID string) (string, error) {
	if strings.TrimSpace(storeID) == "" {
		return "", storeaccess.ErrStoreMissing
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
		return "", storeaccess.ErrStoreMissing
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
