package catalog

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

// A selection candidate is a shared Variant, not an Offer or a checkout
// quote. The optional existing Offer identity belongs only to the owned Store.
type MerchantSharedCatalogVariant struct {
	ProductID string  `json:"productId"`
	VariantID string  `json:"variantId"`
	Name      string  `json:"name"`
	OfferID   *string `json:"offerId"`
}

type MerchantSharedCatalogPage struct {
	ActorID    string                         `json:"actorId"`
	StoreID    string                         `json:"storeId"`
	Items      []MerchantSharedCatalogVariant `json:"items"`
	NextCursor string                         `json:"nextCursor,omitempty"`
}

// No Store publication or orderability assertion is made here. An unpublished
// Store may prepare its assortment. Attachment must recheck the identity and
// eligibility in its own owner transaction; lookup cannot grant mutation.
func readMerchantSharedCatalog(ctx context.Context, db *sql.DB, schema, actor, store string, limit int, cursor, query, status string) (MerchantSharedCatalogPage, error) {
	page := MerchantSharedCatalogPage{ActorID: actor, StoreID: store, Items: []MerchantSharedCatalogVariant{}}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	defer tx.Rollback()
	if err := requireMerchantCatalogStore(ctx, tx, schema, actor, store); err != nil {
		return page, err
	}
	if err := ownerschema.BindTransaction(ctx, tx, schema); err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	rows, err := querySharedVariants(ctx, tx, store, cursor, query, "", status, limit+1)
	if err != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		item, err := scanSharedVariant(rows)
		if err != nil {
			return page, storeaccess.ErrStoreOwnerUnavailable
		}
		if len(page.Items) == limit {
			page.NextCursor = page.Items[len(page.Items)-1].VariantID
			break
		}
		page.Items = append(page.Items, item)
	}
	if rows.Err() != nil || rows.Close() != nil || tx.Commit() != nil {
		return page, storeaccess.ErrStoreOwnerUnavailable
	}
	return page, nil
}

// Shared lookup and attachment use one complete, fixed candidate query.
func querySharedVariants(ctx context.Context, tx *sql.Tx, store, cursor, query, variant, status string, limit int) (*sql.Rows, error) {
	return tx.QueryContext(ctx, `SELECT p.id,v.id,p.name,o.id FROM stores s
		JOIN verticals cv ON cv.id=s.vertical_id AND cv.active
		JOIN products p ON p.shared_vertical_id=cv.id AND p.active
		JOIN variants v ON v.product_id=p.id AND v.sellable AND v.required_attributes_valid
		LEFT JOIN offers o ON o.store_id=s.id AND o.variant_id=v.id
		WHERE s.id=$1 AND v.id COLLATE "C">$2 COLLATE "C"
		  AND ($3='' OR strpos(lower(p.name),lower($3))>0)
		  AND ($4='' OR v.id=$4)
		  AND ($5='' OR ($5='offered' AND o.id IS NOT NULL) OR ($5='not-offered' AND o.id IS NULL))
		ORDER BY v.id COLLATE "C" LIMIT $6`, store, cursor, query, variant, status, limit)
}

func scanSharedVariant(rows *sql.Rows) (MerchantSharedCatalogVariant, error) {
	var item MerchantSharedCatalogVariant
	if err := rows.Scan(&item.ProductID, &item.VariantID, &item.Name, &item.OfferID); err != nil ||
		!publicid.Valid(item.ProductID) || !publicid.Valid(item.VariantID) || !catalogText(item.Name, 160) ||
		(item.OfferID != nil && !publicid.Valid(*item.OfferID)) {
		return MerchantSharedCatalogVariant{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return item, nil
}

// Attachment takes the eligibility rows' locks before running the same query
// as lookup. A separate statement reads the fresh snapshot after a lock wait.
func lockedSharedVariant(ctx context.Context, tx *sql.Tx, store, variant, name string) (string, string, error) {
	var productID, vertical string
	err := tx.QueryRowContext(ctx, `SELECT p.id,cv.id FROM stores s
		JOIN verticals cv ON cv.id=s.vertical_id
		JOIN products p ON p.shared_vertical_id=cv.id
		JOIN variants v ON v.product_id=p.id
		WHERE s.id=$1 AND v.id=$2 FOR SHARE OF cv,p,v`, store, variant).Scan(&productID, &vertical)
	if errors.Is(err, sql.ErrNoRows) {
		return "", "", ErrSharedVariantUnavailable
	}
	if err != nil || !publicid.Valid(productID) || !publicid.Valid(vertical) {
		return "", "", storeaccess.ErrStoreOwnerUnavailable
	}
	rows, err := querySharedVariants(ctx, tx, store, "", "", variant, "", 1)
	if err != nil {
		return "", "", storeaccess.ErrStoreOwnerUnavailable
	}
	defer rows.Close()
	if !rows.Next() {
		if rows.Err() != nil {
			return "", "", storeaccess.ErrStoreOwnerUnavailable
		}
		return "", "", ErrSharedVariantUnavailable
	}
	item, err := scanSharedVariant(rows)
	if err != nil || rows.Close() != nil || rows.Err() != nil || item.ProductID != productID || item.VariantID != variant {
		return "", "", storeaccess.ErrStoreOwnerUnavailable
	}
	if item.Name != name {
		return "", "", ErrSharedVariantUnavailable
	}
	return productID, vertical, nil
}

var ErrSharedVariantUnavailable = errors.New("SHARED_VARIANT_UNAVAILABLE")
var ErrSharedOfferExists = errors.New("SHARED_OFFER_EXISTS")

// Name is the selected owner name, not a proposed rename. Bind it into the
// request fingerprint to preserve the original receipt after later edits.
type MerchantSharedOfferChange struct {
	OperationID string `json:"operationId"`
	VariantID   string `json:"variantId"`
	Name        string `json:"name"`
	PriceYER    string `json:"priceYer"`
	StockUnits  int64  `json:"stockUnits"`
}

func validateSharedOffer(input MerchantSharedOfferChange) (int64, error) {
	if !publicid.Valid(input.VariantID) || !catalogText(input.Name, 160) {
		return 0, ErrInvalidCatalogChange
	}
	_, price, err := validateMerchantCatalogDraft(MerchantCatalogDraftChange{
		OperationID: input.OperationID, Name: input.Name, PriceYER: input.PriceYER, StockUnits: input.StockUnits,
	})
	return price, err
}

// AttachSharedCatalogVariant creates an unpublished Offer only. It never
// writes Product or Variant metadata, modifies other Stores, or reserves stock.
func (s *Catalog) AttachSharedCatalogVariant(ctx context.Context, token, storeID string, input MerchantSharedOfferChange) (MerchantCatalogDraftResult, error) {
	return s.attachSharedCatalogVariant(ctx, storeaccess.NativeMerchantActor(s.identity, token), storeID, input)
}
func (s *Catalog) attachSharedCatalogVariant(ctx context.Context, resolve storeaccess.MerchantActorResolver, storeID string, input MerchantSharedOfferChange) (MerchantCatalogDraftResult, error) {
	actor, err := resolve(ctx)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	if !publicid.Valid(storeID) {
		return MerchantCatalogDraftResult{}, ErrInvalidCatalogChange
	}
	price, err := validateSharedOffer(input)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	payload, err := json.Marshal(struct {
		StoreID string                    `json:"storeId"`
		Shared  MerchantSharedOfferChange `json:"shared"`
	}{storeID, input})
	if err != nil {
		return MerchantCatalogDraftResult{}, ErrInvalidCatalogChange
	}
	hash := sha256.Sum256(payload)
	fingerprint := hex.EncodeToString(hash[:])
	tx, err := s.beginCatalogCommand(ctx, actor, storeID)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	defer tx.Rollback()
	result, err := s.attachSharedCatalogTx(ctx, tx, actor, storeID, input, price, fingerprint)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	if err = s.commitCatalogCommand(ctx, tx, resolve, actor); err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	return result, nil
}

func (s *Catalog) attachSharedCatalogTx(ctx context.Context, tx *sql.Tx, actor, storeID string, input MerchantSharedOfferChange, price int64, fingerprint string) (MerchantCatalogDraftResult, error) {
	if err := ownerschema.BindTransaction(ctx, tx, s.schema); err != nil {
		return MerchantCatalogDraftResult{}, storeaccess.ErrStoreOwnerUnavailable
	}
	offerID, replay, err := s.findCatalogCreation(ctx, tx, actor, storeID, input.OperationID, fingerprint)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	if replay {
		offer, err := s.catalogDraftSnapshot(ctx, tx, storeID, offerID, "SHARED")
		if err != nil {
			return MerchantCatalogDraftResult{}, err
		}
		if offer.VariantID != input.VariantID {
			return MerchantCatalogDraftResult{}, storeaccess.ErrStoreOwnerUnavailable
		}
		offer.Name = input.Name
		offer.PriceYER = input.PriceYER
		offer.StockUnits = input.StockUnits
		offer.DraftVersion = 1
		offer.ProductActive, offer.VariantSellable, offer.RequiredAttributesValid = true, true, true
		offer.Published, offer.Available = false, false
		return MerchantCatalogDraftResult{Offer: offer, Replay: true}, nil
	}
	productID, vertical, err := lockedSharedVariant(ctx, tx, storeID, input.VariantID, input.Name)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	suffix, err := catalogCreationSuffix()
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	offerID = "of-" + suffix
	var inserted string
	err = tx.QueryRowContext(ctx, `INSERT INTO offers(id,store_id,product_id,variant_id,product_scope,shared_vertical_id,published,available,price_yer,stock_units)
		VALUES($1,$2,$3,$4,'SHARED',$5,false,false,$6,$7)
		ON CONFLICT ON CONSTRAINT offers_store_variant_unique DO NOTHING RETURNING id`, offerID, storeID, productID, input.VariantID, vertical, price, input.StockUnits).Scan(&inserted)
	if errors.Is(err, sql.ErrNoRows) {
		return MerchantCatalogDraftResult{}, ErrSharedOfferExists
	}
	if err != nil || inserted != offerID {
		return MerchantCatalogDraftResult{}, storeaccess.ErrUnknownResult
	}
	if err = s.recordCatalogCreation(ctx, tx, actor, storeID, input.OperationID, fingerprint, offerID); err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	return MerchantCatalogDraftResult{Offer: MerchantCatalogOffer{
		ID: offerID, StoreID: storeID, ProductID: productID, ProductScope: "SHARED", VariantID: input.VariantID, Name: input.Name,
		PriceYER: input.PriceYER, StockUnits: input.StockUnits, DraftVersion: 1,
		ProductActive: true, VariantSellable: true, RequiredAttributesValid: true,
	}}, nil
}
