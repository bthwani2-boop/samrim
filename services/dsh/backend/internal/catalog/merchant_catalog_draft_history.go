package catalog

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/lib/pq"
)

// Only committed draft edits are represented; this is not published price
// history, stock movement history, or proof of checkout eligibility.
type MerchantCatalogDraftHistoryEntry struct {
	Version            int64     `json:"version"`
	PreviousPriceYER   string    `json:"previousPriceYer"`
	PriceYER           string    `json:"priceYer"`
	PreviousStockUnits int64     `json:"previousStockUnits"`
	StockUnits         int64     `json:"stockUnits"`
	CommittedAt        time.Time `json:"committedAt"`
}

type MerchantCatalogDraftHistoryPage struct {
	ActorID           string                             `json:"actorId"`
	StoreID           string                             `json:"storeId"`
	OfferID           string                             `json:"offerId"`
	Entries           []MerchantCatalogDraftHistoryEntry `json:"entries"`
	NextBeforeVersion string                             `json:"nextBeforeVersion,omitempty"`
}

func readMerchantCatalogDraftHistory(ctx context.Context, db *sql.DB, schema, actorID, storeID, offerID string, limit int, before int64) (MerchantCatalogDraftHistoryPage, error) {
	if !publicid.Valid(storeID) || !publicid.Valid(offerID) ||
		limit < 1 || limit > 50 || !jsonwire.ValidCounter(before) {
		return MerchantCatalogDraftHistoryPage{}, ErrInvalidCatalogChange
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return MerchantCatalogDraftHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	if err = requireMerchantCatalogStore(ctx, tx, schema, actorID, storeID); err != nil {
		return MerchantCatalogDraftHistoryPage{}, err
	}
	var scopedOffer string
	err = tx.QueryRowContext(ctx, "SELECT id FROM "+pq.QuoteIdentifier(schema)+".offers WHERE store_id=$1 AND id=$2 FOR SHARE", storeID, offerID).Scan(&scopedOffer)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantCatalogDraftHistoryPage{}, identityaccess.ErrForbidden
	}
	if err != nil {
		return MerchantCatalogDraftHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	rows, err := tx.QueryContext(ctx, `SELECT result_version,old_price_yer::text,result_price_yer::text,
		old_stock_units,result_stock_units,committed_at
		FROM `+pq.QuoteIdentifier(schema)+`.catalog_draft_edit_commands
		WHERE store_id=$1 AND offer_id=$2 AND ($3::bigint=0 OR result_version<$3)
		ORDER BY result_version DESC LIMIT $4`, storeID, offerID, before, limit+1)
	if err != nil {
		return MerchantCatalogDraftHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	result := MerchantCatalogDraftHistoryPage{
		ActorID: actorID, StoreID: storeID, OfferID: offerID,
		Entries: make([]MerchantCatalogDraftHistoryEntry, 0, limit),
	}
	for rows.Next() {
		var e MerchantCatalogDraftHistoryEntry
		if err = rows.Scan(&e.Version, &e.PreviousPriceYER, &e.PriceYER, &e.PreviousStockUnits, &e.StockUnits, &e.CommittedAt); err != nil ||
			e.Version < 2 || e.Version > jsonwire.MaxExactInteger || e.CommittedAt.IsZero() {
			return MerchantCatalogDraftHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
		}
		if len(result.Entries) == limit {
			result.NextBeforeVersion = strconv.FormatInt(result.Entries[limit-1].Version, 10)
			break
		}
		e.CommittedAt = e.CommittedAt.UTC()
		result.Entries = append(result.Entries, e)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return MerchantCatalogDraftHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if err = tx.Commit(); err != nil {
		return MerchantCatalogDraftHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return result, nil
}
