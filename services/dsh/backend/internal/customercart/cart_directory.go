package customercart

import (
	"context"
	"net/http"
	"net/url"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

const cartDirectoryLimit = 20

type cartDirectoryEntry struct {
	StoreID   string `json:"storeId"`
	StoreName string `json:"storeName"`
	Version   int64  `json:"version"`
	LineCount int    `json:"lineCount"`
}
type cartDirectoryPage struct {
	ActorID    string               `json:"actorId"`
	Carts      []cartDirectoryEntry `json:"carts"`
	NextCursor string               `json:"nextCursor,omitempty"`
}

// A directory of owned drafts, not an Order, quote, fulfillment or payment claim.
func (h *Handler) listCarts(w http.ResponseWriter, r *http.Request) {
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(query) > 1 || (len(query) > 0 && (len(query["after"]) != 1 || !publicid.Valid(query.Get("after")))) {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	token := customeraccess.Credential(r)
	actor, status := h.Actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	tx, err := h.Begin(ctx, false)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()

	rows, err := tx.QueryContext(ctx, `SELECT c.store_id,
   CASE WHEN s.published AND sc.active AND v.active THEN trim(s.name) ELSE '' END,
   c.version, lines.count
 FROM `+pq.QuoteIdentifier(h.Schema())+`.customer_carts c
 JOIN `+pq.QuoteIdentifier(h.Schema())+`.stores s ON s.id=c.store_id
 JOIN `+pq.QuoteIdentifier(h.Schema())+`.service_cities sc ON sc.id=s.city_id
 JOIN `+pq.QuoteIdentifier(h.Schema())+`.verticals v ON v.id=s.vertical_id
 JOIN LATERAL (SELECT count(*) AS count FROM `+pq.QuoteIdentifier(h.Schema())+`.customer_cart_lines l
   WHERE l.actor_id=c.actor_id AND l.store_id=c.store_id) lines ON lines.count>0
 WHERE c.actor_id=$1 AND c.store_id COLLATE "C">$2
 ORDER BY c.store_id COLLATE "C" LIMIT $3`, actor, query.Get("after"), cartDirectoryLimit+1)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	page := cartDirectoryPage{ActorID: actor, Carts: []cartDirectoryEntry{}}
	for rows.Next() {
		var entry cartDirectoryEntry
		if err = rows.Scan(&entry.StoreID, &entry.StoreName, &entry.Version, &entry.LineCount); err != nil {
			break
		}
		if !jsonwire.ValidVersion(entry.Version) || entry.LineCount < 1 || entry.LineCount > 20 {
			rows.Close()
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		page.Carts = append(page.Carts, entry)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if len(page.Carts) > cartDirectoryLimit {
		page.Carts = page.Carts[:cartDirectoryLimit]
		page.NextCursor = page.Carts[cartDirectoryLimit-1].StoreID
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
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, page, jsonwire.PlainErrorResponse)
}
