package discovery

import (
	"context"
	"database/sql"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

func (s *Server) visibleStore(ctx context.Context, query func(context.Context, string, ...any) (*sql.Rows, error), id string) (publicStore, error) {
	if !publicid.Valid(id) {
		return publicStore{}, sql.ErrNoRows
	}
	rows, err := s.queryPublicStores(ctx, query, publicStoreSelection{id: id, limit: 1})
	if err != nil {
		return publicStore{}, err
	}
	defer rows.Close()
	if !rows.Next() {
		if err := rows.Err(); err != nil {
			return publicStore{}, err
		}
		return publicStore{}, sql.ErrNoRows
	}
	store, err := scanPublicStore(rows.Scan)
	if err != nil {
		return publicStore{}, err
	}
	return store, rows.Close()
}
func (s *Server) storeDetail(ctx context.Context, w http.ResponseWriter, id string, includeProfile bool) {
	tx, err := s.Owner.viewTx(ctx)
	if err != nil {
		publicOfferReadError(w, err)
		return
	}
	defer tx.Rollback()
	st, err := s.visibleStore(ctx, tx.QueryContext, id)
	if err != nil {
		publicOfferReadError(w, err)
		return
	}
	detail := struct {
		publicStore
		Description string `json:"description,omitempty"`
	}{publicStore: st}
	if includeProfile {
		// The description and publication decision share the same owner
		// snapshot. Directory and older detail clients keep the base projection.
		err = tx.QueryRowContext(ctx, "SELECT description FROM "+pq.QuoteIdentifier(s.Owner.Schema)+".stores WHERE id=$1", id).
			Scan(&detail.Description)
		if err != nil {
			errorJSON(w, 503, "OWNER_UNAVAILABLE")
			return
		}
	}
	if err = tx.Commit(); err != nil {
		publicOfferReadError(w, err)
		return
	}
	jsonResponse(w, 200, detail)
}

// All public Offer reads use the same Store and catalog eligibility predicate.
// Store-specific reads separately distinguish withdrawn Stores from empty pages.
func (s *Server) publicEligibleOffersSQL() string {
	return ` FROM ` + pq.QuoteIdentifier(s.Owner.Schema) + `.offers o
		JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.products p ON p.id=o.product_id AND p.store_id=o.store_id
		JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.variants v ON v.id=o.variant_id AND v.product_id=o.product_id
		JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.stores s ON s.id=o.store_id
        JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.service_cities c ON c.id=s.city_id
        JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.verticals sv ON sv.id=s.vertical_id
        WHERE s.published AND c.active AND sv.active AND p.active AND v.sellable AND v.required_attributes_valid
			AND o.published AND o.available AND o.price_yer>0 AND o.stock_units>0`
}

func (s *Server) publicOfferProjectionSQL() string {
	return `SELECT o.id,o.store_id,p.name,o.variant_id,o.price_yer` + s.publicEligibleOffersSQL() + " AND o.store_id=$1"
}

// The list projection also supplies the zero-row readiness probe.
func (s *Server) publicOffersSQL() string {
	return `SELECT o.id,o.store_id,p.name,o.variant_id,o.price_yer,s.name,s.city_id,s.vertical_id` + s.publicEligibleOffersSQL() + `
            AND (($1<>'' AND o.store_id=$1) OR ($1='' AND s.relation='MARKETPLACE'
                AND s.city_id=$7 AND ($8='' OR s.vertical_id=$8)))
            AND o.id>$2
			AND ($4='' OR strpos(translate(lower(normalize(p.name)), $5, $6),
				NULLIF(translate(lower(normalize($4)), $5, $6), ''))>0)
		ORDER BY o.id LIMIT $3`
}

func scanPublicOffer(scan func(...any) error, extra ...any) (publicOffer, error) {
	var offer publicOffer
	err := scan(append([]any{&offer.ID, &offer.StoreID, &offer.Name, &offer.VariantID, &offer.PriceYER}, extra...)...)
	offer.Available = err == nil
	return offer, err
}

func (s *Server) offerDetail(ctx context.Context, w http.ResponseWriter, storeID, offerID string) {
	tx, err := s.Owner.viewTx(ctx)
	if err != nil {
		publicOfferReadError(w, err)
		return
	}
	defer tx.Rollback()
	if _, err := s.visibleStore(ctx, tx.QueryContext, storeID); err != nil {
		publicOfferReadError(w, err)
		return
	}
	offer, err := scanPublicOffer(tx.QueryRowContext(ctx, s.publicOfferProjectionSQL()+" AND o.id=$2", storeID, offerID).Scan)
	if err != nil {
		publicOfferReadError(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		publicOfferReadError(w, err)
		return
	}
	jsonResponse(w, http.StatusOK, offer)
}

type marketplaceOffer struct {
	Offer      publicOffer `json:"offer"`
	StoreName  string      `json:"storeName"`
	CityID     string      `json:"cityId"`
	VerticalID string      `json:"verticalId"`
}

func (s *Server) listOffers(ctx context.Context, w http.ResponseWriter, r *http.Request, id string) {
	marketplace := id == ""
	kind, city, vertical := "offers", "", ""
	scopeID := id
	if marketplace {
		kind = "marketplace-offers"
		city = r.URL.Query().Get("city_id")
		if !publicid.Valid(city) {
			errorJSON(w, 400, "INVALID_CITY")
			return
		}
		var valid bool
		vertical, valid = publicVertical(r)
		if !valid {
			errorJSON(w, 400, "INVALID_VERTICAL")
			return
		}
		scopeID = city
	}
	search, scope, valid := publicSearch(r, scopeID)
	if !valid {
		errorJSON(w, 400, "INVALID_SEARCH")
		return
	}
	if !validPublicListSelectors(r, marketplace) {
		errorJSON(w, 400, "INVALID_REQUEST")
		return
	}
	limit, ok := limitParam(r)
	if !ok {
		errorJSON(w, 400, "INVALID_LIMIT")
		return
	}
	if marketplace {
		scope = scopedStoreCursor(scope, vertical)
	}
	cursor, err := readPublicCursor(r, kind, scope)
	if err != nil {
		cursorError(w, err)
		return
	}
	tx, err := s.Owner.viewTx(ctx)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	defer tx.Rollback()
	if !marketplace {
		if _, err = s.visibleStore(ctx, tx.QueryContext, id); err != nil {
			publicOfferReadError(w, err)
			return
		}
	}
	rev, err := s.Owner.revision(ctx, tx)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	after, err := cursor.after(rev)
	if err != nil {
		cursorError(w, err)
		return
	}
	// Search, cursor and paging are bound values.
	rows, err := tx.QueryContext(ctx, s.publicOffersSQL(), id, after, limit+1, search, searchArabicVariants, searchArabicReplacements, city, vertical)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	items := make([]marketplaceOffer, 0, limit+1)
	for rows.Next() {
		var hit marketplaceOffer
		off, e := scanPublicOffer(rows.Scan, &hit.StoreName, &hit.CityID, &hit.VerticalID)
		if e != nil {
			err = e
			break
		}
		hit.Offer = off
		items = append(items, hit)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	if err = tx.Commit(); err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	next := ""
	if len(items) > limit {
		items = items[:limit]
		next = makeCursor(pageCursor{Kind: kind, Scope: scope, After: items[limit-1].Offer.ID, Revision: rev})
	}
	if marketplace {
		jsonResponse(w, 200, page[marketplaceOffer]{Items: items, Revision: rev, NextCursor: next})
		return
	}
	offers := make([]publicOffer, 0, len(items))
	for _, hit := range items {
		offers = append(offers, hit.Offer)
	}
	jsonResponse(w, 200, page[publicOffer]{Items: offers, Revision: rev, NextCursor: next})
}
