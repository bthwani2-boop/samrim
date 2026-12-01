package discovery

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strconv"

	"github.com/lib/pq"
)

type offerEstimate struct {
	StoreID     string `json:"storeId"`
	OfferID     string `json:"offerId"`
	VariantID   string `json:"variantId"`
	Quantity    int64  `json:"quantity"`
	UnitYER     string `json:"unitYer"`
	SubtotalYER string `json:"subtotalYer"`
}

func estimateQuantity(rawQuery string) (int64, bool) {
	parameters, err := url.ParseQuery(rawQuery)
	if err != nil || len(parameters) != 1 || len(parameters["quantity"]) != 1 {
		return 0, false
	}
	raw := parameters.Get("quantity")
	quantity, err := strconv.ParseInt(raw, 10, 32)
	return quantity, err == nil && quantity > 0 && strconv.FormatInt(quantity, 10) == raw
}

func (s *Server) estimateOffer(ctx context.Context, w http.ResponseWriter, r *http.Request, storeID, offerID string) {
	quantity, valid := estimateQuantity(r.URL.RawQuery)
	if !valid {
		errorJSON(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	tx, err := s.Owner.viewTx(ctx)
	if err != nil {
		errorJSON(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	defer tx.Rollback()
	if _, err := s.visibleStore(ctx, tx.QueryContext, storeID); err != nil {
		estimateReadError(w, err)
		return
	}
	result := offerEstimate{StoreID: storeID, OfferID: offerID, Quantity: quantity}
	var available bool
	// The estimate shares the same Store, product and Offer eligibility as listing.
	query := `SELECT o.variant_id, o.price_yer::text,
		(o.price_yer::numeric * $3::integer)::text, o.stock_units >= $3::integer
		FROM ` + pq.QuoteIdentifier(s.Owner.Schema) + `.offers o
		JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.products p ON p.id=o.product_id AND p.store_id=o.store_id
		JOIN ` + pq.QuoteIdentifier(s.Owner.Schema) + `.variants v ON v.id=o.variant_id AND v.product_id=o.product_id
		WHERE o.store_id=$1 AND p.active AND v.sellable AND v.required_attributes_valid
			AND o.published AND o.available AND o.price_yer>0 AND o.stock_units>0
			AND o.id=$2`
	if err := tx.QueryRowContext(ctx, query, storeID, offerID, quantity).
		Scan(&result.VariantID, &result.UnitYER, &result.SubtotalYER, &available); err != nil {
		estimateReadError(w, err)
		return
	}
	if err := tx.Commit(); err != nil {
		estimateReadError(w, err)
		return
	}
	if !available {
		errorJSON(w, http.StatusConflict, "INSUFFICIENT_AVAILABLE_QUANTITY")
		return
	}
	jsonResponse(w, http.StatusOK, result)
}

func estimateReadError(w http.ResponseWriter, err error) {
	if errors.Is(err, sql.ErrNoRows) {
		errorJSON(w, http.StatusNotFound, "NOT_FOUND")
		return
	}
	errorJSON(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
}
