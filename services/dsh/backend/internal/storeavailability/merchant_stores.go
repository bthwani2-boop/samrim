package storeavailability

import (
	"context"
	"errors"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/lib/pq"
)

// MerchantStore is a read projection of DSH ownership, not a permission
// to publish, pay out, or act as an Operator.
type MerchantStore struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Relation  string `json:"relation"`
	Published bool   `json:"published"`
}

type MerchantStoreStanding struct {
	ActorID string          `json:"actorId"`
	Stores  []MerchantStore `json:"stores"`
}

type MerchantStoreLister interface {
	ListOwnedMerchantStores(context.Context, string) ([]MerchantStore, error)
}

func (s *Service) ListMerchantStores(ctx context.Context, token string) (MerchantStoreStanding, error) {
	if s == nil {
		return MerchantStoreStanding{}, ErrUnauthorized
	}
	reader, _ := s.grants.(MerchantStoreLister)
	return listMerchantStores(ctx, token, s.identity, reader)
}

func listMerchantStores(ctx context.Context, token string, identity IdentitySessions, reader MerchantStoreLister) (MerchantStoreStanding, error) {
	if identity == nil || token == "" || strings.TrimSpace(token) != token {
		return MerchantStoreStanding{}, ErrUnauthorized
	}
	actor, err := identity.ResolveCurrentSession(ctx, token)
	if errors.Is(err, ErrIdentityUnavailable) {
		return MerchantStoreStanding{}, ErrIdentityUnavailable
	}
	if err != nil || !identityaccess.ValidActorID(actor.Subject) {
		return MerchantStoreStanding{}, ErrUnauthorized
	}
	if actor.Role != MerchantRole {
		return MerchantStoreStanding{}, ErrForbidden
	}
	if reader == nil {
		return MerchantStoreStanding{}, ErrStoreOwnerUnavailable
	}
	stores, err := reader.ListOwnedMerchantStores(ctx, actor.Subject)
	if err != nil || len(stores) > 100 {
		return MerchantStoreStanding{}, ErrStoreOwnerUnavailable
	}
	// The ownership query may outlive the authenticated session. Do not
	// release its private projection until the same actor and role are current.
	current, err := identity.ResolveCurrentSession(ctx, token)
	if errors.Is(err, ErrIdentityUnavailable) {
		return MerchantStoreStanding{}, ErrIdentityUnavailable
	}
	if err != nil || current != actor {
		return MerchantStoreStanding{}, ErrUnauthorized
	}
	if stores == nil {
		stores = []MerchantStore{}
	}
	return MerchantStoreStanding{ActorID: actor.Subject, Stores: stores}, nil
}

// The repository uses the same representation contract before querying
// the canonical ownership predicate, and never returns a partial page.
func (g *PostgresStoreGrants) ListOwnedMerchantStores(ctx context.Context, actorID string) ([]MerchantStore, error) {
	if g == nil || g.db == nil || !identityaccess.ValidActorID(actorID) {
		return nil, ErrForbidden
	}
	rows, err := g.db.QueryContext(ctx, `SELECT id,name,relation,published FROM `+pq.QuoteIdentifier(g.schema)+`.stores
 WHERE owner_actor_id=$1 ORDER BY id LIMIT 101`, actorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	stores := make([]MerchantStore, 0)
	for rows.Next() {
		if len(stores) == 100 {
			return nil, ErrStoreOwnerUnavailable
		}
		var store MerchantStore
		if err := rows.Scan(&store.ID, &store.Name, &store.Relation, &store.Published); err != nil {
			return nil, err
		}
		stores = append(stores, store)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return stores, nil
}
