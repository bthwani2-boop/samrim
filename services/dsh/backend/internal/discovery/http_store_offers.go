package discovery

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/lib/pq"
)

func (s *Server) visibleStore(ctx context.Context, query func(context.Context, string, ...any) (*sql.Rows, error), id string) (publicStore, error) {
	if !validID(id) {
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
func (s *Server) storeDetail(ctx context.Context, w http.ResponseWriter, id string) {
	if s.Owner == nil || s.Owner.DB == nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	st, e := s.visibleStore(ctx, s.Owner.DB.QueryContext, id)
	if errors.Is(e, sql.ErrNoRows) {
		errorJSON(w, 404, "NOT_FOUND")
		return
	}
	if e != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	jsonResponse(w, 200, st)
}

// All public Offer reads share one eligibility predicate. Store publication
// is checked in the same read transaction before this projection is queried.
func (s *Server) publicEligibleOffersSQL() string {
	return ` FROM ` + pq.QuoteIdentifier(s.Owner.Schema) + `.offers o
		JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.products p ON p.id=o.product_id AND p.store_id=o.store_id
		JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.variants v ON v.id=o.variant_id AND v.product_id=o.product_id
		WHERE o.store_id=$1 AND p.active AND v.sellable AND v.required_attributes_valid
			AND o.published AND o.available AND o.price_yer>0 AND o.stock_units>0`
}

func (s *Server) publicOfferProjectionSQL() string {
	return `SELECT o.id,o.store_id,p.name,o.variant_id,o.price_yer` + s.publicEligibleOffersSQL()
}

// The list projection also supplies the zero-row readiness probe.
func (s *Server) publicOffersSQL() string {
	return s.publicOfferProjectionSQL() + `
			AND o.id>$2
			AND ($4='' OR strpos(translate(lower(normalize(p.name)), $5, $6),
				NULLIF(translate(lower(normalize($4)), $5, $6), ''))>0)
		ORDER BY o.id LIMIT $3`
}

func scanPublicOffer(scan func(...any) error) (publicOffer, error) {
	var offer publicOffer
	err := scan(&offer.ID, &offer.StoreID, &offer.Name, &offer.VariantID, &offer.PriceYER)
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

func (s *Server) listOffers(ctx context.Context, w http.ResponseWriter, r *http.Request, id string) {
	search, scope, valid := publicSearch(r, id)
	if !valid {
		errorJSON(w, 400, "INVALID_SEARCH")
		return
	}
	if !validPublicListSelectors(r, false) {
		errorJSON(w, 400, "INVALID_REQUEST")
		return
	}
	limit, ok := limitParam(r)
	if !ok {
		errorJSON(w, 400, "INVALID_LIMIT")
		return
	}
	cursor, err := readPublicCursor(r, "offers", scope)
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
	_, err = s.visibleStore(ctx, tx.QueryContext, id)
	if errors.Is(err, sql.ErrNoRows) {
		errorJSON(w, 404, "NOT_FOUND")
		return
	}
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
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
	rows, err := tx.QueryContext(ctx, s.publicOffersSQL(), id, after, limit+1, search, searchArabicVariants, searchArabicReplacements)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	items := make([]publicOffer, 0, limit+1)
	for rows.Next() {
		off, e := scanPublicOffer(rows.Scan)
		if e != nil {
			err = e
			break
		}
		items = append(items, off)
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
	result := page[publicOffer]{Items: items, Revision: rev}
	if len(items) > limit {
		result.Items = items[:limit]
		result.NextCursor = makeCursor(pageCursor{Kind: "offers", Scope: scope, After: items[limit-1].ID, Revision: rev})
	}
	jsonResponse(w, 200, result)
}
