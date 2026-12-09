package catalog

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

// Draft creation deliberately writes only DSH's existing Product, Variant and
// StoreOffer tables. It cannot publish, allocate stock or accept an Order.
type MerchantCatalogDraftChange struct {
	OperationID string `json:"operationId"`
	Name        string `json:"name"`
	PriceYER    string `json:"priceYer"`
	StockUnits  int64  `json:"stockUnits"`
}
type MerchantCatalogDraftResult struct {
	Offer  MerchantCatalogOffer `json:"offer"`
	Replay bool                 `json:"replay"`
}

func validateMerchantCatalogDraft(input MerchantCatalogDraftChange) (MerchantCatalogDraftChange, int64, error) {
	input.Name = strings.TrimSpace(input.Name)
	if !publicid.ValidOperation(input.OperationID) ||
		!catalogText(input.Name, 160) ||
		input.StockUnits < 0 || input.StockUnits > maxCatalogStockUnits {
		return input, 0, ErrInvalidCatalogChange
	}
	price, valid := jsonwire.ParseCanonicalNonnegativeInt64(input.PriceYER)
	if !valid || price == 0 {
		return input, 0, ErrInvalidCatalogChange
	}
	return input, price, nil
}

func catalogDraftFingerprint(storeID string, input MerchantCatalogDraftChange) (string, error) {
	payload, err := json.Marshal(struct {
		StoreID string                     `json:"storeId"`
		Input   MerchantCatalogDraftChange `json:"input"`
	}{StoreID: storeID, Input: input})
	if err != nil {
		return "", ErrInvalidCatalogChange
	}
	hash := sha256.Sum256(payload)
	return hex.EncodeToString(hash[:]), nil
}

func lockCatalogProductName(ctx context.Context, tx *sql.Tx, verticalID, name string) error {
	_, err := tx.ExecContext(ctx, `SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
		'dsh.catalog-product-name:' || $1 || ':' || lower(pg_catalog.normalize(btrim($2), 'NFC')), 0))`, verticalID, name)
	if err != nil {
		return storeaccess.ErrStoreOwnerUnavailable
	}
	return nil
}

func lockMerchantCatalogProductName(ctx context.Context, tx *sql.Tx, storeID, name string) (string, error) {
	var verticalID string
	if err := tx.QueryRowContext(ctx, "SELECT vertical_id FROM stores WHERE id=$1 FOR SHARE", storeID).Scan(&verticalID); err != nil {
		return "", storeaccess.ErrStoreOwnerUnavailable
	}
	if err := lockCatalogProductName(ctx, tx, verticalID, name); err != nil {
		return "", err
	}
	return verticalID, nil
}

func (s *Catalog) catalogDraftSnapshot(ctx context.Context, tx *sql.Tx, storeID, offerID, scope string) (MerchantCatalogOffer, error) {
	var item MerchantCatalogOffer
	item.StoreID = storeID
	err := tx.QueryRowContext(ctx, `SELECT o.id,p.id,p.name,v.id,o.price_yer::text,
  o.stock_units,o.draft_version,p.active,v.sellable,v.required_attributes_valid,o.published,o.available
  FROM offers o JOIN products p ON p.id=o.product_id AND p.scope=o.product_scope AND p.scope_id=o.product_scope_id
  JOIN variants v ON v.id=o.variant_id AND v.product_id=p.id
  WHERE o.store_id=$1 AND o.id=$2 AND o.product_scope=$3`, storeID, offerID, scope).
		Scan(&item.ID, &item.ProductID, &item.Name, &item.VariantID, &item.PriceYER,
			&item.StockUnits, &item.DraftVersion, &item.ProductActive, &item.VariantSellable,
			&item.RequiredAttributesValid, &item.Published, &item.Available)
	if err != nil || !validCatalogDraftNumbers(item.DraftVersion, item.StockUnits) {
		return MerchantCatalogOffer{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if scope == "SHARED" {
		item.ProductScope = scope
	}
	return item, nil
}

// Keep the original actor bound to every confirmation, including replays.
func confirmMerchantCatalogActor(ctx context.Context, resolve storeaccess.MerchantActorResolver, expectedActor string) error {
	if err := resolve.Confirm(ctx, expectedActor); err != nil {
		return storeaccess.ErrUnknownResult
	}
	return nil
}

// All draft commands share one relation-bound transaction and actor lock.
func (s *Catalog) beginCatalogCommand(ctx context.Context, actor, storeID string) (*sql.Tx, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	if err = ownerschema.BindTransaction(ctx, tx, s.schema); err != nil {
		_ = tx.Rollback()
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84932,hashtext($1))", actor); err != nil {
		_ = tx.Rollback()
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	if err = requireMerchantCatalogStore(ctx, tx, s.schema, actor, storeID); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

// Never report success until the original actor is confirmed on both sides
// of commit. A failed commit or lost confirmation has an unknown outcome.
func (s *Catalog) commitCatalogCommand(ctx context.Context, tx *sql.Tx, resolve storeaccess.MerchantActorResolver, actor string) error {
	if err := confirmMerchantCatalogActor(ctx, resolve, actor); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return storeaccess.ErrUnknownResult
	}
	if err := confirmMerchantCatalogActor(ctx, resolve, actor); err != nil {
		return err
	}
	return nil
}

func (s *Catalog) createCatalogDraft(ctx context.Context, resolve storeaccess.MerchantActorResolver, storeID string, input MerchantCatalogDraftChange) (MerchantCatalogDraftResult, error) {
	actorID, err := resolve(ctx)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	if !publicid.Valid(storeID) {
		return MerchantCatalogDraftResult{}, ErrInvalidCatalogChange
	}
	input, price, err := validateMerchantCatalogDraft(input)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	fingerprint, err := catalogDraftFingerprint(storeID, input)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	tx, err := s.beginCatalogCommand(ctx, actorID, storeID)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	defer tx.Rollback()
	result, err := s.createCatalogDraftTx(ctx, tx, actorID, storeID, input, price, fingerprint)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	if err = s.commitCatalogCommand(ctx, tx, resolve, actorID); err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	return result, nil
}

// Creation of either Product scope uses one immutable operation namespace.
func (s *Catalog) findCatalogCreation(ctx context.Context, tx *sql.Tx, actorID, storeID, operationID, fingerprint string) (string, bool, error) {
	var oldHash, oldStore, offerID string
	err := tx.QueryRowContext(ctx, `SELECT request_hash,store_id,offer_id FROM catalog_draft_commands
  WHERE actor_id=$1 AND operation_id=$2`, actorID, operationID).Scan(&oldHash, &oldStore, &offerID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, storeaccess.ErrStoreOwnerUnavailable
	}
	if oldHash != fingerprint || oldStore != storeID {
		return "", false, storeaccess.ErrOperationConflict
	}
	if !publicid.Valid(offerID) {
		return "", false, storeaccess.ErrStoreOwnerUnavailable
	}
	return offerID, true, nil
}

func (s *Catalog) recordCatalogCreation(ctx context.Context, tx *sql.Tx, actorID, storeID, operationID, fingerprint, offerID string) error {
	if _, err := tx.ExecContext(ctx, `INSERT INTO catalog_draft_commands
  (actor_id,operation_id,request_hash,store_id,offer_id) VALUES ($1,$2,$3,$4,$5)`,
		actorID, operationID, fingerprint, storeID, offerID); err != nil {
		return storeaccess.ErrUnknownResult
	}
	return nil
}

func (s *Catalog) createCatalogDraftTx(ctx context.Context, tx *sql.Tx, actorID, storeID string, input MerchantCatalogDraftChange, price int64, fingerprint string) (MerchantCatalogDraftResult, error) {
	if _, err := lockMerchantCatalogProductName(ctx, tx, storeID, input.Name); err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	return s.createCatalogDraftTxLocked(ctx, tx, actorID, storeID, input, price, fingerprint)
}

// The caller holds the Store/vertical name lock across admission and insert.
func (s *Catalog) createCatalogDraftTxLocked(ctx context.Context, tx *sql.Tx, actorID, storeID string, input MerchantCatalogDraftChange, price int64, fingerprint string) (MerchantCatalogDraftResult, error) {
	offerID, replay, err := s.findCatalogCreation(ctx, tx, actorID, storeID, input.OperationID, fingerprint)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	if replay {
		offer, readErr := s.catalogDraftSnapshot(ctx, tx, storeID, offerID, "STORE_SCOPED")
		if readErr != nil {
			return MerchantCatalogDraftResult{}, readErr
		}
		// Replays return the ORIGINAL committed result, even after a later
		// authorized draft edit, not an unrelated current Product snapshot.
		offer.Name = input.Name
		offer.PriceYER = input.PriceYER
		offer.StockUnits = input.StockUnits
		offer.DraftVersion = 1
		offer.ProductActive, offer.VariantSellable, offer.RequiredAttributesValid = false, false, false
		offer.Published, offer.Available = false, false
		offer.DraftEditable = catalogDraftEditable(offer, true)
		return MerchantCatalogDraftResult{Offer: offer, Replay: true}, nil
	}
	id, err := catalogCreationSuffix()
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	productID, variantID := "p-"+id, "v-"+id
	offerID = "of-" + id
	if _, err = tx.ExecContext(ctx, `INSERT INTO products(id,store_id,name,active) VALUES ($1,$2,$3,false)`,
		productID, storeID, input.Name); err != nil {
		return MerchantCatalogDraftResult{}, storeaccess.ErrUnknownResult
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO variants(id,product_id,sellable,required_attributes_valid) VALUES ($1,$2,false,false)`,
		variantID, productID); err != nil {
		return MerchantCatalogDraftResult{}, storeaccess.ErrUnknownResult
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units)
  VALUES ($1,$2,$3,$4,false,false,$5,$6)`,
		offerID, storeID, productID, variantID, price, input.StockUnits); err != nil {
		return MerchantCatalogDraftResult{}, storeaccess.ErrUnknownResult
	}
	if err = s.recordCatalogCreation(ctx, tx, actorID, storeID, input.OperationID, fingerprint, offerID); err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	offer := MerchantCatalogOffer{
		ID: offerID, StoreID: storeID, ProductID: productID, Name: input.Name,
		VariantID: variantID, PriceYER: input.PriceYER, StockUnits: input.StockUnits, DraftVersion: 1,
		ProductActive: false, VariantSellable: false, RequiredAttributesValid: false,
		Published: false, Available: false,
	}
	offer.DraftEditable = catalogDraftEditable(offer, true)
	return MerchantCatalogDraftResult{Offer: offer, Replay: false}, nil
}

type catalogCreationCommand func(context.Context, storeaccess.MerchantActorResolver, string) (MerchantCatalogDraftResult, error)
type catalogCreationDecoder func(http.ResponseWriter, *http.Request) (catalogCreationCommand, error)

func NewMerchantCatalogDraftHandler(service *Catalog) (http.Handler, error) {
	return newMerchantCatalogCreationHandler(service, "createCurrentMerchantCatalogDraft", func(w http.ResponseWriter, r *http.Request) (catalogCreationCommand, error) {
		var wire struct {
			OperationID string `json:"operationId"`
			Name        string `json:"name"`
			PriceYER    string `json:"priceYer"`
			StockUnits  *int64 `json:"stockUnits"`
		}
		if jsonwire.DecodeObject(w, r, 8192, &wire) != nil || wire.StockUnits == nil {
			return nil, ErrInvalidCatalogChange
		}
		command := MerchantCatalogDraftChange{OperationID: wire.OperationID, Name: wire.Name, PriceYER: wire.PriceYER, StockUnits: *wire.StockUnits}
		return func(ctx context.Context, resolve storeaccess.MerchantActorResolver, store string) (MerchantCatalogDraftResult, error) {
			return service.createCatalogDraft(ctx, resolve, store, command)
		}, nil
	})
}

func NewMerchantSharedOfferHandler(service *Catalog) (http.Handler, error) {
	return newMerchantCatalogCreationHandler(service, "attachCurrentMerchantSharedVariant", func(w http.ResponseWriter, r *http.Request) (catalogCreationCommand, error) {
		var wire struct {
			OperationID string `json:"operationId"`
			VariantID   string `json:"variantId"`
			Name        string `json:"name"`
			PriceYER    string `json:"priceYer"`
			StockUnits  *int64 `json:"stockUnits"`
		}
		if jsonwire.DecodeObject(w, r, 8192, &wire) != nil || wire.StockUnits == nil {
			return nil, ErrInvalidCatalogChange
		}
		command := MerchantSharedOfferChange{OperationID: wire.OperationID, VariantID: wire.VariantID, Name: wire.Name, PriceYER: wire.PriceYER, StockUnits: *wire.StockUnits}
		return func(ctx context.Context, resolve storeaccess.MerchantActorResolver, store string) (MerchantCatalogDraftResult, error) {
			return service.attachSharedCatalogVariant(ctx, resolve, store, command)
		}, nil
	})
}

// One HTTP mutation boundary for both creation commands: identical current
// bearer, origin, bounded decode, deadline, and creation/replay semantics.
func newMerchantCatalogCreationHandler(service *Catalog, operation string, decode catalogCreationDecoder) (http.Handler, error) {
	if !service.configured() {
		return nil, storeaccess.ErrStoreOwnerUnavailable
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if !publicid.Valid(r.PathValue("storeID")) || r.URL.RawQuery != "" || r.URL.ForceQuery ||
			!browseraccess.NativeOrAdmitted(r) {
			writeFailure(w, ErrInvalidCatalogChange)
			return
		}
		resolve, err := storeaccess.RequestMerchantActor(service.identity, r, operation)
		if err != nil {
			writeFailure(w, err)
			return
		}
		command, err := decode(w, r)
		if err != nil {
			writeFailure(w, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		result, err := command(ctx, resolve, r.PathValue("storeID"))
		switch {
		case errors.Is(err, ErrSharedVariantUnavailable):
			jsonwire.WriteJSON(w, http.StatusConflict, map[string]string{"code": ErrSharedVariantUnavailable.Error()})
		case errors.Is(err, ErrSharedOfferExists):
			jsonwire.WriteJSON(w, http.StatusConflict, map[string]string{"code": ErrSharedOfferExists.Error()})
		case err != nil:
			writeFailure(w, err)
		default:
			status := http.StatusCreated
			if result.Replay {
				status = http.StatusOK
			}
			jsonwire.WriteJSON(w, status, result)
		}
	}), nil
}
