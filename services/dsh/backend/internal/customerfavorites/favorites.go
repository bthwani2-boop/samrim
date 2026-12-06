package customerfavorites

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

type Handler struct{ *customeraccess.Scope }

func Routes(scope *customeraccess.Scope) []customeraccess.Route {
	h := &Handler{Scope: scope}
	return []customeraccess.Route{
		{Method: "GET", Path: "/v1/customers/me/favorite-stores", Operation: "listCurrentCustomerFavoriteStores", Handler: h.favorites},
		{Method: "GET", Path: "/v1/customers/me/favorite-stores/{storeID}", Operation: "getCurrentCustomerFavoriteStore", Handler: h.favorites},
		{Method: "PUT", Path: "/v1/customers/me/favorite-stores/{storeID}", Operation: "setCurrentCustomerFavoriteStore", Handler: h.favorites},
	}
}

const favoritePageLimit = 20

type favoriteState struct {
	ActorID  string `json:"actorId"`
	StoreID  string `json:"storeId"`
	Favorite bool   `json:"favorite"`
}
type favoritePage struct {
	ActorID    string   `json:"actorId"`
	StoreIDs   []string `json:"storeIds"`
	NextCursor string   `json:"nextCursor,omitempty"`
}

func decodeFavorite(w http.ResponseWriter, r *http.Request) (bool, bool) {
	var input struct {
		Favorite *bool `json:"favorite"`
	}
	if !browseraccess.NativeOrAdmitted(r) || jsonwire.DecodeObject(w, r, 256, &input) != nil || input.Favorite == nil {
		return false, false
	}
	return *input.Favorite, true
}

// The existing isolated Customer transport verifies the purchasing actor.
// Favorites never make a Store public or grant checkout access.
func (h *Handler) favorites(w http.ResponseWriter, r *http.Request) {
	store := r.PathValue("storeID")
	write := r.Method == http.MethodPut
	list := store == ""
	var after string
	if list && !write {
		query, err := url.ParseQuery(r.URL.RawQuery)
		if err != nil || len(query) > 1 || (len(query) > 0 && (len(query["after"]) != 1 || !publicid.Valid(query.Get("after")))) {
			jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
			return
		}
		after = query.Get("after")
	} else if !publicid.Valid(store) || r.URL.RawQuery != "" {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	var desired bool
	if write {
		var ok bool
		desired, ok = decodeFavorite(w, r)
		if !ok {
			jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	token := customeraccess.Credential(r)
	actor, status := h.Actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	tx, err := h.Begin(ctx, write)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()

	var result any
	switch {
	case list:
		page := favoritePage{ActorID: actor, StoreIDs: []string{}}
		rows, e := tx.QueryContext(ctx, "SELECT f.store_id FROM "+pq.QuoteIdentifier(h.Schema())+".customer_favorite_stores f JOIN "+pq.QuoteIdentifier(h.Schema())+".stores s ON s.id=f.store_id JOIN "+pq.QuoteIdentifier(h.Schema())+".service_cities c ON c.id=s.city_id JOIN "+pq.QuoteIdentifier(h.Schema())+".verticals v ON v.id=s.vertical_id WHERE f.actor_id=$1 AND f.store_id COLLATE \"C\">$2 AND s.published AND c.active AND v.active ORDER BY f.store_id COLLATE \"C\" LIMIT $3", actor, after, favoritePageLimit+1)
		if e != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		for rows.Next() {
			var id string
			if err = rows.Scan(&id); err != nil {
				break
			}
			page.StoreIDs = append(page.StoreIDs, id)
		}
		if err == nil {
			err = rows.Err()
		}
		rows.Close()
		if err != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		if len(page.StoreIDs) > favoritePageLimit {
			page.StoreIDs = page.StoreIDs[:favoritePageLimit]
			page.NextCursor = page.StoreIDs[favoritePageLimit-1]
		}
		result = page
	case write:
		if desired {
			// Keep eligibility rows stable until the mutation commits; withdrawal
			// after commit is still enforced on every read of the favorite set.
			var id string
			err = tx.QueryRowContext(ctx, `SELECT s.id FROM `+pq.QuoteIdentifier(h.Schema())+`.stores s JOIN `+pq.QuoteIdentifier(h.Schema())+`.service_cities c ON c.id=s.city_id JOIN `+pq.QuoteIdentifier(h.Schema())+`.verticals v ON v.id=s.vertical_id
				WHERE s.id=$1 AND s.published AND c.active AND v.active FOR SHARE OF s,c,v`, store).Scan(&id)
			if errors.Is(err, sql.ErrNoRows) {
				h.RejectDecision(w, ctx, token, actor, http.StatusNotFound, "STORE_UNAVAILABLE")
				return
			}
			if err == nil {
				_, err = tx.ExecContext(ctx, "INSERT INTO "+pq.QuoteIdentifier(h.Schema())+".customer_favorite_stores(actor_id,store_id) VALUES ($1,$2) ON CONFLICT (actor_id,store_id) DO NOTHING", actor, store)
			}
		} else {
			_, err = tx.ExecContext(ctx, "DELETE FROM "+pq.QuoteIdentifier(h.Schema())+".customer_favorite_stores WHERE actor_id=$1 AND store_id=$2", actor, store)
		}
		if err != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		result = favoriteState{actor, store, desired}
	default:
		var favorite bool
		err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM "+pq.QuoteIdentifier(h.Schema())+".customer_favorite_stores f JOIN "+pq.QuoteIdentifier(h.Schema())+".stores s ON s.id=f.store_id JOIN "+pq.QuoteIdentifier(h.Schema())+".service_cities c ON c.id=s.city_id JOIN "+pq.QuoteIdentifier(h.Schema())+".verticals v ON v.id=s.vertical_id WHERE f.actor_id=$1 AND f.store_id=$2 AND s.published AND c.active AND v.active)", actor, store).Scan(&favorite)
		if err != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		result = favoriteState{actor, store, favorite}
	}
	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if err = tx.Commit(); err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		if write {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
		} else {
			jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		}
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, result, jsonwire.PlainErrorResponse)
}
