package storeavailability

import (
	"context"
	"net/http"
	"time"

	"github.com/lib/pq"
)

type catalogVertical struct {
	ID     string `json:"id"`
	Active bool   `json:"active"`
}
type catalogVerticalPage struct {
	ActorID    string            `json:"actorId"`
	Items      []catalogVertical `json:"items"`
	NextCursor string            `json:"nextCursor,omitempty"`
}

func (g *PostgresStoreGrants) listCatalogVerticals(ctx context.Context, actor, after string) (catalogVerticalPage, error) {
	page := catalogVerticalPage{ActorID: actor, Items: []catalogVertical{}}
	if g == nil || g.db == nil {
		return page, ErrStoreOwnerUnavailable
	}
	rows, err := g.db.QueryContext(ctx, "SELECT id,active FROM "+pq.QuoteIdentifier(g.schema)+".verticals WHERE id COLLATE \"C\">$1 COLLATE \"C\" ORDER BY id COLLATE \"C\" LIMIT $2", after, categoryPageLimit+1)
	if err != nil {
		return page, ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		var item catalogVertical
		if err := rows.Scan(&item.ID, &item.Active); err != nil {
			return page, ErrStoreOwnerUnavailable
		}
		if len(page.Items) == categoryPageLimit {
			page.NextCursor = page.Items[len(page.Items)-1].ID
			break
		}
		page.Items = append(page.Items, item)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return page, ErrStoreOwnerUnavailable
	}
	return page, nil
}

// Read the canonical registry, not the public city/store projection.
func NewOperatorCatalogVerticalsHandler(identity IdentitySessions, grants *PostgresStoreGrants) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		after, ok := publicationReviewCursor(r.URL.RawQuery)
		if !ok || r.URL.ForceQuery || r.ContentLength != 0 || len(r.TransferEncoding) != 0 {
			writeFailure(w, ErrInvalidChange)
			return
		}
		token, ok := bearerToken(r)
		if !ok {
			writeFailure(w, ErrUnauthorized)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		actor, err := currentCatalogOperator(ctx, identity, token)
		if err != nil {
			writeFailure(w, err)
			return
		}
		page, readErr := grants.listCatalogVerticals(ctx, actor, after)
		current, err := currentCatalogOperator(ctx, identity, token)
		if err != nil || current != actor || ctx.Err() != nil {
			if err == nil {
				err = ErrForbidden
			}
			writeFailure(w, err)
			return
		}
		if readErr != nil {
			writeFailure(w, readErr)
			return
		}
		writeJSON(w, http.StatusOK, page)
	})
}
