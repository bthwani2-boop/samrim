package discovery

import (
	"context"
	"database/sql"
	"errors"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/lib/pq"
)

// Store, publication, city and Offer remain DSH facts. No client-side fallback or duplicate writer.
type Owner struct {
	DB     *sql.DB
	Schema string
}

func New(db *sql.DB, schema string) (*Owner, error) {
	if db == nil || !ownerschema.Valid(schema) {
		return nil, errors.New("invalid DSH schema identifier")
	}
	return &Owner{DB: db, Schema: schema}, nil
}

// Public page revisions are exact JSON numbers shared with the SDK.
// The same closed domain is enforced at the fresh SQL owner.
func (o *Owner) revision(ctx context.Context, tx *sql.Tx) (int64, error) {
	var revision int64
	if err := tx.QueryRowContext(ctx, "SELECT revision FROM "+pq.QuoteIdentifier(o.Schema)+".public_revision WHERE singleton").Scan(&revision); err != nil {
		return 0, err
	}
	if !jsonwire.ValidCounter(revision) {
		return 0, errors.New("public revision outside exact JSON domain")
	}
	return revision, nil
}
