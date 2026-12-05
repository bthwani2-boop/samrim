package storeavailability

import (
	"context"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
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

func (store MerchantStore) valid() bool {
	return publicid.Valid(store.ID) && validRegistrationRelation(store.Relation) &&
		utf8.ValidString(store.Name) && utf8.RuneCountInString(store.Name) <= 120 &&
		strings.TrimSpace(store.Name) != "" && !strings.ContainsFunc(store.Name, unicode.IsControl)
}

// Admit the complete owner projection without repairing names or hiding rows.
// Existing stored names may have edge whitespace; preserve the exact value.
func validMerchantStoreProjection(stores []MerchantStore) bool {
	if len(stores) > 100 {
		return false
	}
	seen := make(map[string]struct{}, len(stores))
	for _, store := range stores {
		if !store.valid() {
			return false
		}
		if _, duplicate := seen[store.ID]; duplicate {
			return false
		}
		seen[store.ID] = struct{}{}
	}
	return true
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
	return readMerchantStores(ctx, func(ctx context.Context) (VerifiedActor, error) {
		return identity.ResolveCurrentSession(ctx, token)
	}, reader)
}

// Both native sessions and exact Merchant directory grants use one DSH
// ownership projection and recheck the same authority before disclosure.
func readMerchantStores(ctx context.Context, resolve func(context.Context) (VerifiedActor, error), reader MerchantStoreLister) (MerchantStoreStanding, error) {
	actor, err := resolve(ctx)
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
	if err != nil || !validMerchantStoreProjection(stores) {
		return MerchantStoreStanding{}, ErrStoreOwnerUnavailable
	}
	// The ownership query may outlive the authenticated session. Do not
	// release its private projection until the same actor and role are current.
	current, err := resolve(ctx)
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
