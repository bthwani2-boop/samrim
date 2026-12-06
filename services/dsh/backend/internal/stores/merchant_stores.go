package stores

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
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
	return publicid.Valid(store.ID) && storeaccess.ValidRelation(store.Relation) &&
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

func listMerchantStores(ctx context.Context, token string, identity identityaccess.Sessions, reader MerchantStoreLister) (MerchantStoreStanding, error) {
	if identity == nil || token == "" || strings.TrimSpace(token) != token {
		return MerchantStoreStanding{}, identityaccess.ErrUnauthorized
	}
	return readMerchantStores(ctx, func(ctx context.Context) (identityaccess.VerifiedActor, error) {
		return identity.ResolveCurrentSession(ctx, token)
	}, reader)
}

// Both native sessions and exact Merchant directory grants use one DSH
// ownership projection and recheck the same authority before disclosure.
func readMerchantStores(ctx context.Context, resolve func(context.Context) (identityaccess.VerifiedActor, error), reader MerchantStoreLister) (MerchantStoreStanding, error) {
	actor, err := resolve(ctx)
	if errors.Is(err, identityaccess.ErrIdentityUnavailable) {
		return MerchantStoreStanding{}, identityaccess.ErrIdentityUnavailable
	}
	if err != nil || !identityaccess.ValidActorID(actor.Subject) {
		return MerchantStoreStanding{}, identityaccess.ErrUnauthorized
	}
	if actor.Role != identityaccess.MerchantRole {
		return MerchantStoreStanding{}, identityaccess.ErrForbidden
	}
	if reader == nil {
		return MerchantStoreStanding{}, storeaccess.ErrStoreOwnerUnavailable
	}
	stores, err := reader.ListOwnedMerchantStores(ctx, actor.Subject)
	if err != nil || !validMerchantStoreProjection(stores) {
		return MerchantStoreStanding{}, storeaccess.ErrStoreOwnerUnavailable
	}
	// The ownership query may outlive the authenticated session. Do not
	// release its private projection until the same actor and role are current.
	current, err := resolve(ctx)
	if errors.Is(err, identityaccess.ErrIdentityUnavailable) {
		return MerchantStoreStanding{}, identityaccess.ErrIdentityUnavailable
	}
	if err != nil || current != actor {
		return MerchantStoreStanding{}, identityaccess.ErrUnauthorized
	}
	if stores == nil {
		stores = []MerchantStore{}
	}
	return MerchantStoreStanding{ActorID: actor.Subject, Stores: stores}, nil
}

// The repository uses the same representation contract before querying
// the canonical ownership predicate, and never returns a partial page.
func (g *PostgresRepository) ListOwnedMerchantStores(ctx context.Context, actorID string) ([]MerchantStore, error) {
	if g == nil || g.db == nil || !identityaccess.ValidActorID(actorID) {
		return nil, identityaccess.ErrForbidden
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
			return nil, storeaccess.ErrStoreOwnerUnavailable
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

// NewMerchantStandingHandler exposes only the current Merchant's owned Store read.
func NewMerchantStandingHandler(identity identityaccess.Sessions, reader MerchantStoreLister) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet || r.URL.RawQuery != "" || r.URL.ForceQuery || r.URL.RawPath != "" || !jsonwire.ReadEmpty(r) {
			writeFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
			writeFailure(w, identityaccess.ErrForbidden)
			return
		}
		var standing MerchantStoreStanding
		var err error
		if token, ok := identityaccess.Bearer(r.Header); ok {
			standing, err = listMerchantStores(r.Context(), token, identity, reader)
		} else if token, ok := identityaccess.BrowserOwnerGrant(r.Header); ok {
			resolver, available := identity.(interface {
				ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
			})
			if !available {
				writeFailure(w, identityaccess.ErrIdentityUnavailable)
				return
			}
			standing, err = readMerchantStores(r.Context(), func(ctx context.Context) (identityaccess.VerifiedActor, error) {
				return resolver.ResolveBrowserOwnerGrant(ctx, token, "listCurrentMerchantStores")
			}, reader)
		} else {
			writeFailure(w, identityaccess.ErrUnauthorized)
			return
		}
		if err != nil {
			writeFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, standing)
	})
}
