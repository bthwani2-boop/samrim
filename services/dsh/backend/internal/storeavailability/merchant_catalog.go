package storeavailability

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

// MerchantCatalogOffer is the private Store-scoped DSH projection of the
// existing Product, Variant and Offer records. It does not create another
// catalogue writer or imply that an unpublished item is purchasable.
type MerchantCatalogOffer struct {
	ID                      string `json:"id"`
	StoreID                 string `json:"storeId"`
	ProductID               string `json:"productId"`
	ProductScope            string `json:"productScope,omitempty"`
	Name                    string `json:"name"`
	VariantID               string `json:"variantId"`
	PriceYER                string `json:"priceYer"`
	StockUnits              int64  `json:"stockUnits"`
	DraftVersion            int64  `json:"draftVersion"`
	ProductActive           bool   `json:"productActive"`
	VariantSellable         bool   `json:"variantSellable"`
	RequiredAttributesValid bool   `json:"requiredAttributesValid"`
	Published               bool   `json:"published"`
	Available               bool   `json:"available"`
}

type MerchantCatalogPage struct {
	ActorID    string                 `json:"actorId"`
	StoreID    string                 `json:"storeId"`
	Items      []MerchantCatalogOffer `json:"items"`
	NextCursor string                 `json:"nextCursor,omitempty"`
}

const (
	maxCatalogVersion    int64 = 9007199254740991
	maxCatalogStockUnits int64 = 2147483647
)

func validCatalogDraftNumbers(version, stockUnits int64) bool {
	return version >= 1 && version <= maxCatalogVersion && stockUnits >= 0 && stockUnits <= maxCatalogStockUnits
}

func validCatalogExpectedVersion(version int64) bool {
	return version >= 1 && version < maxCatalogVersion
}

func validMerchantInventorySummary(summary MerchantInventorySummary) bool {
	return summary.TotalOffers >= 0 && summary.TotalOffers <= maxCatalogVersion &&
		summary.PublishedOffers >= 0 && summary.PublishedOffers <= maxCatalogVersion &&
		summary.AvailableOffers >= 0 && summary.AvailableOffers <= maxCatalogVersion &&
		summary.UnavailableOffers >= 0 && summary.UnavailableOffers <= maxCatalogVersion &&
		summary.StockoutOffers >= 0 && summary.StockoutOffers <= maxCatalogVersion &&
		summary.PublishedOffers <= summary.TotalOffers &&
		summary.AvailableOffers <= summary.PublishedOffers &&
		summary.UnavailableOffers == summary.PublishedOffers-summary.AvailableOffers &&
		summary.StockoutOffers <= summary.UnavailableOffers
}

// Read-only private endpoint. A current Merchant bearer and a Store row owned
// by that actor are checked again in the same DSH transaction as the data.
// No delegated Store grants are accepted until they are implemented by DSH.
type merchantCatalogReadKind uint8

const (
	merchantCatalogPageRead merchantCatalogReadKind = iota
	merchantInventoryRead
	merchantDraftHistoryRead
	merchantSharedVariantRead
)

func NewMerchantCatalogHandler(identity IdentitySessions, db *sql.DB, schema string) (http.Handler, error) {
	return newMerchantCatalogReadHandler(identity, db, schema, merchantCatalogPageRead)
}

func NewMerchantInventorySummaryHandler(identity IdentitySessions, db *sql.DB, schema string) (http.Handler, error) {
	return newMerchantCatalogReadHandler(identity, db, schema, merchantInventoryRead)
}

func NewMerchantCatalogDraftHistoryHandler(identity IdentitySessions, db *sql.DB, schema string) (http.Handler, error) {
	return newMerchantCatalogReadHandler(identity, db, schema, merchantDraftHistoryRead)
}

func NewMerchantSharedCatalogHandler(identity IdentitySessions, db *sql.DB, schema string) (http.Handler, error) {
	return newMerchantCatalogReadHandler(identity, db, schema, merchantSharedVariantRead)
}

func newMerchantCatalogReadHandler(identity IdentitySessions, db *sql.DB, schema string, kind merchantCatalogReadKind) (http.Handler, error) {
	if identity == nil || db == nil || !ownerschema.Valid(schema) {
		return nil, ErrStoreOwnerUnavailable
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		token, ok := identityaccess.Bearer(r.Header)
		if !ok {
			writeFailure(w, ErrUnauthorized)
			return
		}
		var limit int
		var before int64
		var cursor, query, status string
		var valid bool
		if kind == merchantDraftHistoryRead {
			limit, before, valid = policyHistoryParams(r.URL.RawQuery)
			valid = valid && !r.URL.ForceQuery && r.ContentLength == 0 && len(r.TransferEncoding) == 0 &&
				publicid.Valid(r.PathValue("storeID")) && publicid.Valid(r.PathValue("offerID")) &&
				before <= maxCatalogVersion
		} else {
			limit, cursor, query, status, valid = merchantCatalogPageParameters(r, kind)
			valid = valid && (kind != merchantInventoryRead || r.URL.RawQuery == "")
		}
		if !valid {
			writeFailure(w, ErrInvalidChange)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		actor, err := identity.ResolveCurrentSession(ctx, token)
		switch {
		case errors.Is(err, ErrIdentityUnavailable):
			writeFailure(w, ErrIdentityUnavailable)
			return
		case err != nil || !identityaccess.ValidActorID(actor.Subject):
			writeFailure(w, ErrUnauthorized)
			return
		case actor.Role != MerchantRole:
			writeFailure(w, ErrForbidden)
			return
		}
		var result any
		switch kind {
		case merchantInventoryRead:
			result, err = readMerchantInventorySummary(ctx, db, schema, actor.Subject, r.PathValue("storeID"))
		case merchantDraftHistoryRead:
			result, err = readMerchantCatalogDraftHistory(ctx, db, schema, actor.Subject, r.PathValue("storeID"), r.PathValue("offerID"), limit, before)
		case merchantSharedVariantRead:
			result, err = readMerchantSharedCatalog(ctx, db, schema, actor.Subject, r.PathValue("storeID"), limit, cursor, query, status)
		default:
			result, err = readMerchantCatalog(ctx, db, schema, actor.Subject, r.PathValue("storeID"), limit, cursor, query, status)
		}
		if err != nil {
			writeFailure(w, err)
			return
		}
		current, err := identity.ResolveCurrentSession(ctx, token)
		if err != nil || current != actor {
			if errors.Is(err, ErrIdentityUnavailable) {
				writeFailure(w, ErrIdentityUnavailable)
			} else {
				writeFailure(w, ErrUnauthorized)
			}
			return
		}
		writeJSON(w, http.StatusOK, result)
	}), nil
}

func merchantCatalogPageParameters(r *http.Request, kind merchantCatalogReadKind) (int, string, string, string, bool) {
	if !publicid.Valid(r.PathValue("storeID")) ||
		r.URL.ForceQuery || r.ContentLength != 0 || len(r.TransferEncoding) > 0 {
		return 0, "", "", "", false
	}
	params, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || len(params) > 4 {
		return 0, "", "", "", false
	}
	limit := 20
	cursor, query, status := "", "", ""
	for key, values := range params {
		if len(values) != 1 || (key != "q" && values[0] == "") {
			return 0, "", "", "", false
		}
		switch key {
		case "limit":
			raw := values[0]
			if len(raw) > 2 || (len(raw) > 1 && raw[0] == '0') {
				return 0, "", "", "", false
			}
			for _, digit := range raw {
				if digit < '0' || digit > '9' {
					return 0, "", "", "", false
				}
			}
			n, e := strconv.Atoi(raw)
			if e != nil || n < 1 || n > 50 {
				return 0, "", "", "", false
			}
			limit = n
		case "cursor":
			if !publicid.Valid(values[0]) {
				return 0, "", "", "", false
			}
			cursor = values[0]
		case "q":
			raw := values[0]
			if !utf8.ValidString(raw) || utf8.RuneCountInString(raw) > 80 || strings.ContainsRune(raw, 0) {
				return 0, "", "", "", false
			}
			query = strings.TrimSpace(raw)
		case "status":
			switch values[0] {
			case "offered", "not-offered":
				if kind != merchantSharedVariantRead {
					return 0, "", "", "", false
				}
				status = values[0]
			case "published", "unpublished", "available", "unavailable", "stockout":
				if kind == merchantSharedVariantRead {
					return 0, "", "", "", false
				}
				status = values[0]
			default:
				return 0, "", "", "", false
			}
		default:
			return 0, "", "", "", false
		}
	}
	return limit, cursor, query, status, true
}

// Both private reads derive from one fixed owner projection. NOT MATERIALIZED
// permits PostgreSQL to push the page predicates into the Store-scoped join;
// the inventory branch is independent of page, cursor and search limits.
func readMerchantCatalogProjection(ctx context.Context, db *sql.DB, schema, actorID, storeID string, limit int, cursor, query, status string, inventory bool) ([]byte, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	if err := requireMerchantCatalogStore(ctx, tx, schema, actorID, storeID); err != nil {
		return nil, err
	}
	var projection []byte
	err = tx.QueryRowContext(ctx, `WITH catalog AS NOT MATERIALIZED (
		SELECT o.id,o.product_id,o.product_scope,o.name,o.variant_id,
			o.price_yer::text AS price_yer,o.stock_units,o.draft_version,
			o.product_active,o.variant_sellable,o.required_attributes_valid,
			o.published,o.available,o.offer_eligible AS eligible
		FROM `+pq.QuoteIdentifier(schema)+`.customer_offer_states o
		WHERE o.store_id=$1
	)
	SELECT CASE WHEN $6::boolean THEN (
		SELECT jsonb_build_object(
			'totalOffers', COUNT(*),
			'publishedOffers', COUNT(*) FILTER (WHERE published),
			'availableOffers', COUNT(*) FILTER (WHERE eligible),
			'unavailableOffers', COUNT(*) FILTER (WHERE published AND NOT eligible),
			'stockoutOffers', COUNT(*) FILTER (WHERE published AND stock_units=0)
		) FROM catalog
	) ELSE (
		SELECT COALESCE(jsonb_agg(jsonb_build_object(
			'id', id, 'productId', product_id, 'name', name, 'variantId', variant_id,
			'priceYer', price_yer, 'stockUnits', stock_units, 'draftVersion', draft_version,
			'productActive', product_active, 'variantSellable', variant_sellable,
			'requiredAttributesValid', required_attributes_valid,
			'published', published, 'available', available
		) || CASE WHEN product_scope='SHARED' THEN jsonb_build_object('productScope',product_scope) ELSE '{}'::jsonb END
		ORDER BY id COLLATE "C"), '[]'::jsonb)
		FROM (
			SELECT * FROM catalog
			WHERE id COLLATE "C" > $2
			AND ($4 = '' OR strpos(lower(name), lower($4)) > 0)
			AND CASE $5
				WHEN '' THEN true
				WHEN 'published' THEN published
				WHEN 'unpublished' THEN NOT published
				WHEN 'available' THEN eligible
				WHEN 'unavailable' THEN published AND NOT eligible
				WHEN 'stockout' THEN published AND stock_units=0
				ELSE false
			END
			ORDER BY id COLLATE "C" LIMIT $3
		) AS page
	) END`, storeID, cursor, limit, query, status, inventory).Scan(&projection)
	if err != nil {
		return nil, ErrStoreOwnerUnavailable
	}
	if err := tx.Commit(); err != nil {
		return nil, ErrStoreOwnerUnavailable
	}
	return projection, nil
}

func readMerchantCatalog(ctx context.Context, db *sql.DB, schema, actorID, storeID string, limit int, cursor, query, status string) (MerchantCatalogPage, error) {
	projection, err := readMerchantCatalogProjection(ctx, db, schema, actorID, storeID, limit+1, cursor, query, status, false)
	if err != nil {
		return MerchantCatalogPage{}, err
	}
	result := MerchantCatalogPage{ActorID: actorID, StoreID: storeID, Items: []MerchantCatalogOffer{}}
	if err := json.Unmarshal(projection, &result.Items); err != nil || result.Items == nil {
		return MerchantCatalogPage{}, ErrStoreOwnerUnavailable
	}
	for i := range result.Items {
		if !validCatalogDraftNumbers(result.Items[i].DraftVersion, result.Items[i].StockUnits) {
			return MerchantCatalogPage{}, ErrStoreOwnerUnavailable
		}
		result.Items[i].StoreID = storeID
	}
	if len(result.Items) > limit {
		result.Items = result.Items[:limit]
		result.NextCursor = result.Items[len(result.Items)-1].ID
	}
	return result, nil
}

type MerchantInventorySummary struct {
	ActorID           string `json:"actorId"`
	StoreID           string `json:"storeId"`
	TotalOffers       int64  `json:"totalOffers"`
	PublishedOffers   int64  `json:"publishedOffers"`
	AvailableOffers   int64  `json:"availableOffers"`
	UnavailableOffers int64  `json:"unavailableOffers"`
	StockoutOffers    int64  `json:"stockoutOffers"`
}

func requireMerchantCatalogStore(ctx context.Context, tx *sql.Tx, schema, actorID, storeID string) error {
	// All private catalog reads and writes use the same authoritative actor
	// domain and the same transaction-bound Store ownership predicate.
	if !identityaccess.ValidActorID(actorID) {
		return ErrUnauthorized
	}
	if !publicid.Valid(storeID) {
		return ErrInvalidChange
	}
	var owner string
	if err := tx.QueryRowContext(ctx, "SELECT owner_actor_id FROM "+pq.QuoteIdentifier(schema)+".stores WHERE id=$1 FOR SHARE", storeID).Scan(&owner); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrForbidden
		}
		return ErrStoreOwnerUnavailable
	}
	if owner != actorID {
		return ErrForbidden
	}
	return nil
}

// Availability is Offer-level catalog eligibility, not Store orderability.
func readMerchantInventorySummary(ctx context.Context, db *sql.DB, schema, actorID, storeID string) (MerchantInventorySummary, error) {
	projection, err := readMerchantCatalogProjection(ctx, db, schema, actorID, storeID, 0, "", "", "", true)
	if err != nil {
		return MerchantInventorySummary{}, err
	}
	var result MerchantInventorySummary
	if err := json.Unmarshal(projection, &result); err != nil || !validMerchantInventorySummary(result) {
		return MerchantInventorySummary{}, ErrStoreOwnerUnavailable
	}
	result.ActorID, result.StoreID = actorID, storeID
	return result, nil
}
