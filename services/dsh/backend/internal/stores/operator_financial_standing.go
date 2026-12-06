package stores

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

// FinancialStanding is the minimum DSH-owned identity of a Store for
// WLT agreement review. It grants no payment, publication or write rights.
type FinancialStanding struct {
	ActorID      string `json:"actorId"`
	StoreID      string `json:"storeId"`
	Relation     string `json:"relation"`
	OwnerActorID string `json:"ownerActorId"`
}

func currentFinanceReviewer(ctx context.Context, identity identityaccess.Sessions, token string, grant bool) (string, error) {
	if identity == nil {
		return "", identityaccess.ErrIdentityUnavailable
	}
	var actor identityaccess.VerifiedActor
	var err error
	if grant {
		resolver, ok := identity.(interface {
			ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
		})
		if !ok {
			return "", identityaccess.ErrIdentityUnavailable
		}
		actor, err = resolver.ResolveBrowserOwnerGrant(ctx, token, "getOperatorStoreFinancialStanding")
	} else {
		actor, err = identity.ResolveCurrentSession(ctx, token)
	}
	if err != nil {
		return "", err
	}
	if !identityaccess.ValidActorID(actor.Subject) {
		return "", identityaccess.ErrUnauthorized
	}
	if actor.Role != identityaccess.OperatorRole {
		return "", identityaccess.ErrForbidden
	}
	if !grant {
		if err = identity.RequireOperatorPermission(ctx, token, actor.Subject, "finance"); err != nil {
			return "", err
		}
	}
	return actor.Subject, nil
}

func (g *PostgresRepository) readFinancialStanding(ctx context.Context, store string) (FinancialStanding, error) {
	if g == nil || g.db == nil {
		return FinancialStanding{}, storeaccess.ErrStoreOwnerUnavailable
	}
	var result FinancialStanding
	err := g.db.QueryRowContext(ctx, "SELECT id,relation,owner_actor_id FROM "+pq.QuoteIdentifier(g.schema)+".stores WHERE id=$1", store).Scan(&result.StoreID, &result.Relation, &result.OwnerActorID)
	if errors.Is(err, sql.ErrNoRows) {
		return FinancialStanding{}, storeaccess.ErrStoreMissing
	}
	if err != nil || result.StoreID != store || !storeaccess.ValidRelation(result.Relation) || !identityaccess.ValidActorID(result.OwnerActorID) {
		return FinancialStanding{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return result, nil
}

// NewOperatorFinancialStandingHandler reads the exact Store, published or not,
// after explicit current Finance admission. Reverify the same actor before
// revealing even the existence or absence of the Store.
func NewOperatorFinancialStandingHandler(identity identityaccess.Sessions, grants *PostgresRepository) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		store := r.PathValue("storeID")
		if !publicid.Valid(store) || r.URL.RawQuery != "" || r.URL.ForceQuery || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			writeFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		token, ok := identityaccess.Bearer(r.Header)
		grant := false
		if !ok {
			token, ok = identityaccess.BrowserOwnerGrant(r.Header)
			grant = ok
		}
		if !ok {
			writeFailure(w, identityaccess.ErrUnauthorized)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		actor, err := currentFinanceReviewer(ctx, identity, token, grant)
		if err != nil {
			writeFailure(w, err)
			return
		}
		result, readErr := grants.readFinancialStanding(ctx, store)
		if readErr != nil && !errors.Is(readErr, storeaccess.ErrStoreMissing) {
			writeFailure(w, readErr)
			return
		}
		current, err := currentFinanceReviewer(ctx, identity, token, grant)
		if err != nil {
			writeFailure(w, err)
			return
		}
		if current != actor {
			writeFailure(w, identityaccess.ErrForbidden)
			return
		}
		if ctx.Err() != nil {
			writeFailure(w, storeaccess.ErrStoreOwnerUnavailable)
			return
		}
		if readErr != nil {
			writeFailure(w, readErr)
			return
		}
		result.ActorID = actor
		jsonwire.WriteJSON(w, http.StatusOK, result)
	})
}
