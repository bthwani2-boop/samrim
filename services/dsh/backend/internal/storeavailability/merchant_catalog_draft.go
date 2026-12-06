package storeavailability

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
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
	if !operationIDRule.MatchString(input.OperationID) ||
		!utf8.ValidString(input.Name) || len([]rune(input.Name)) < 1 || len([]rune(input.Name)) > 160 ||
		strings.ContainsFunc(input.Name, unicode.IsControl) ||
		len(input.PriceYER) < 1 || len(input.PriceYER) > 19 || (len(input.PriceYER) > 1 && input.PriceYER[0] == '0') ||
		input.StockUnits < 0 || input.StockUnits > maxCatalogStockUnits {
		return input, 0, ErrRegistrationInvalid
	}
	for _, digit := range input.PriceYER {
		if digit < '0' || digit > '9' {
			return input, 0, ErrRegistrationInvalid
		}
	}
	price, err := strconv.ParseInt(input.PriceYER, 10, 64)
	if err != nil || price < 1 {
		return input, 0, ErrRegistrationInvalid
	}
	return input, price, nil
}

func (s *MerchantStoreRegistrar) catalogDraftSnapshot(ctx context.Context, tx *sql.Tx, storeID, offerID, scope string) (MerchantCatalogOffer, error) {
	var item MerchantCatalogOffer
	item.StoreID = storeID
	err := tx.QueryRowContext(ctx, `SELECT o.id,p.id,p.name,v.id,o.price_yer::text,
  o.stock_units,o.draft_version,p.active,v.sellable,v.required_attributes_valid,o.published,o.available
  FROM `+pq.QuoteIdentifier(s.grants.schema)+`.offers o JOIN `+pq.QuoteIdentifier(s.grants.schema)+`.products p ON p.id=o.product_id AND p.scope=o.product_scope AND p.scope_id=o.product_scope_id
  JOIN `+pq.QuoteIdentifier(s.grants.schema)+`.variants v ON v.id=o.variant_id AND v.product_id=p.id
  WHERE o.store_id=$1 AND o.id=$2 AND o.product_scope=$3`, storeID, offerID, scope).
		Scan(&item.ID, &item.ProductID, &item.Name, &item.VariantID, &item.PriceYER,
			&item.StockUnits, &item.DraftVersion, &item.ProductActive, &item.VariantSellable,
			&item.RequiredAttributesValid, &item.Published, &item.Available)
	if err != nil || !validCatalogDraftNumbers(item.DraftVersion, item.StockUnits) {
		return MerchantCatalogOffer{}, ErrStoreOwnerUnavailable
	}
	if scope == "SHARED" {
		item.ProductScope = scope
	}
	return item, nil
}

// Keep the original actor bound to every confirmation, including replays.
func (s *MerchantStoreRegistrar) confirmCatalogActor(ctx context.Context, token, expectedActor string) error {
	if err := s.nativeActor(token).confirm(ctx, expectedActor); err != nil {
		return ErrUnknownResult
	}
	return nil
}

// All draft commands share one relation-bound transaction and actor lock.
func (s *MerchantStoreRegistrar) beginCatalogCommand(ctx context.Context, actor, storeID string) (*sql.Tx, error) {
	tx, err := s.grants.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, ErrStoreOwnerUnavailable
	}
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(84932,hashtext($1))", actor); err != nil {
		_ = tx.Rollback()
		return nil, ErrStoreOwnerUnavailable
	}
	if err = requireMerchantCatalogStore(ctx, tx, s.grants.schema, actor, storeID); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

// Never report success until the original actor is confirmed on both sides
// of commit. A failed commit or lost confirmation has an unknown outcome.
func (s *MerchantStoreRegistrar) commitCatalogCommand(ctx context.Context, tx *sql.Tx, resolve merchantActorResolver, actor string) error {
	if err := resolve.confirm(ctx, actor); err != nil {
		return ErrUnknownResult
	}
	if err := tx.Commit(); err != nil {
		return ErrUnknownResult
	}
	if err := resolve.confirm(ctx, actor); err != nil {
		return ErrUnknownResult
	}
	return nil
}

func (s *MerchantStoreRegistrar) CreateCatalogDraft(
	ctx context.Context, token, storeID string, input MerchantCatalogDraftChange,
) (MerchantCatalogDraftResult, error) {
	return s.createCatalogDraft(ctx, s.nativeActor(token), storeID, input)
}
func (s *MerchantStoreRegistrar) createCatalogDraft(ctx context.Context, resolve merchantActorResolver, storeID string, input MerchantCatalogDraftChange) (MerchantCatalogDraftResult, error) {
	actorID, err := resolve(ctx)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	if !publicid.Valid(storeID) {
		return MerchantCatalogDraftResult{}, ErrRegistrationInvalid
	}
	input, price, err := validateMerchantCatalogDraft(input)
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	payload, err := json.Marshal(struct {
		StoreID string                     `json:"storeId"`
		Input   MerchantCatalogDraftChange `json:"input"`
	}{StoreID: storeID, Input: input})
	if err != nil {
		return MerchantCatalogDraftResult{}, ErrRegistrationInvalid
	}
	hash := sha256.Sum256(payload)
	fingerprint := hex.EncodeToString(hash[:])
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
func (s *MerchantStoreRegistrar) findCatalogCreation(ctx context.Context, tx *sql.Tx, actorID, storeID, operationID, fingerprint string) (string, bool, error) {
	var oldHash, oldStore, offerID string
	err := tx.QueryRowContext(ctx, `SELECT request_hash,store_id,offer_id FROM catalog_draft_commands
  WHERE actor_id=$1 AND operation_id=$2`, actorID, operationID).Scan(&oldHash, &oldStore, &offerID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, ErrStoreOwnerUnavailable
	}
	if oldHash != fingerprint || oldStore != storeID {
		return "", false, ErrOperationConflict
	}
	if !publicid.Valid(offerID) {
		return "", false, ErrStoreOwnerUnavailable
	}
	return offerID, true, nil
}

func (s *MerchantStoreRegistrar) recordCatalogCreation(ctx context.Context, tx *sql.Tx, actorID, storeID, operationID, fingerprint, offerID string) error {
	if _, err := tx.ExecContext(ctx, `INSERT INTO catalog_draft_commands
  (actor_id,operation_id,request_hash,store_id,offer_id) VALUES ($1,$2,$3,$4,$5)`,
		actorID, operationID, fingerprint, storeID, offerID); err != nil {
		return ErrUnknownResult
	}
	return nil
}

func catalogCreationSuffix() (string, error) {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "", ErrStoreOwnerUnavailable
	}
	return hex.EncodeToString(random[:]), nil
}

func (s *MerchantStoreRegistrar) createCatalogDraftTx(ctx context.Context, tx *sql.Tx, actorID, storeID string, input MerchantCatalogDraftChange, price int64, fingerprint string) (MerchantCatalogDraftResult, error) {
	if err := ownerschema.BindTransaction(ctx, tx, s.grants.schema); err != nil {
		return MerchantCatalogDraftResult{}, ErrStoreOwnerUnavailable
	}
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
		return MerchantCatalogDraftResult{Offer: offer, Replay: true}, nil
	}
	id, err := catalogCreationSuffix()
	if err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	productID, variantID := "p-"+id, "v-"+id
	offerID = "of-" + id
	if _, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(s.grants.schema)+`.products(id,store_id,name,active) VALUES ($1,$2,$3,false)`,
		productID, storeID, input.Name); err != nil {
		return MerchantCatalogDraftResult{}, ErrUnknownResult
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(s.grants.schema)+`.variants(id,product_id,sellable,required_attributes_valid) VALUES ($1,$2,false,false)`,
		variantID, productID); err != nil {
		return MerchantCatalogDraftResult{}, ErrUnknownResult
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(s.grants.schema)+`.offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units)
  VALUES ($1,$2,$3,$4,false,false,$5,$6)`,
		offerID, storeID, productID, variantID, price, input.StockUnits); err != nil {
		return MerchantCatalogDraftResult{}, ErrUnknownResult
	}
	if err = s.recordCatalogCreation(ctx, tx, actorID, storeID, input.OperationID, fingerprint, offerID); err != nil {
		return MerchantCatalogDraftResult{}, err
	}
	return MerchantCatalogDraftResult{Offer: MerchantCatalogOffer{
		ID: offerID, StoreID: storeID, ProductID: productID, Name: input.Name,
		VariantID: variantID, PriceYER: input.PriceYER, StockUnits: input.StockUnits, DraftVersion: 1,
		ProductActive: false, VariantSellable: false, RequiredAttributesValid: false,
		Published: false, Available: false,
	}, Replay: false}, nil
}

type catalogCreationCommand func(context.Context, merchantActorResolver, string) (MerchantCatalogDraftResult, error)
type catalogCreationDecoder func(http.ResponseWriter, *http.Request) (catalogCreationCommand, error)

func NewMerchantCatalogDraftHandler(registrar *MerchantStoreRegistrar) (http.Handler, error) {
	return newMerchantCatalogCreationHandler(registrar, "createCurrentMerchantCatalogDraft", func(w http.ResponseWriter, r *http.Request) (catalogCreationCommand, error) {
		var wire struct {
			OperationID string `json:"operationId"`
			Name        string `json:"name"`
			PriceYER    string `json:"priceYer"`
			StockUnits  *int64 `json:"stockUnits"`
		}
		if decodeUniqueJSON(w, r, 8192, &wire) != nil || wire.StockUnits == nil {
			return nil, ErrRegistrationInvalid
		}
		command := MerchantCatalogDraftChange{OperationID: wire.OperationID, Name: wire.Name, PriceYER: wire.PriceYER, StockUnits: *wire.StockUnits}
		return func(ctx context.Context, resolve merchantActorResolver, store string) (MerchantCatalogDraftResult, error) {
			return registrar.createCatalogDraft(ctx, resolve, store, command)
		}, nil
	})
}

func NewMerchantSharedOfferHandler(registrar *MerchantStoreRegistrar) (http.Handler, error) {
	return newMerchantCatalogCreationHandler(registrar, "attachCurrentMerchantSharedVariant", func(w http.ResponseWriter, r *http.Request) (catalogCreationCommand, error) {
		var wire struct {
			OperationID string `json:"operationId"`
			VariantID   string `json:"variantId"`
			Name        string `json:"name"`
			PriceYER    string `json:"priceYer"`
			StockUnits  *int64 `json:"stockUnits"`
		}
		if decodeUniqueJSON(w, r, 8192, &wire) != nil || wire.StockUnits == nil {
			return nil, ErrRegistrationInvalid
		}
		command := MerchantSharedOfferChange{OperationID: wire.OperationID, VariantID: wire.VariantID, Name: wire.Name, PriceYER: wire.PriceYER, StockUnits: *wire.StockUnits}
		return func(ctx context.Context, resolve merchantActorResolver, store string) (MerchantCatalogDraftResult, error) {
			return registrar.attachSharedCatalogVariant(ctx, resolve, store, command)
		}, nil
	})
}

// One HTTP mutation boundary for both creation commands: identical current
// bearer, origin, bounded decode, deadline, and creation/replay semantics.
func newMerchantCatalogCreationHandler(registrar *MerchantStoreRegistrar, operation string, decode catalogCreationDecoder) (http.Handler, error) {
	if registrar == nil || registrar.identity == nil || registrar.grants == nil || registrar.grants.db == nil {
		return nil, ErrStoreOwnerUnavailable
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
			writeRegistrationFailure(w, ErrRegistrationInvalid)
			return
		}
		resolve, err := requestMerchantActor(registrar.identity, r, operation)
		if err != nil {
			writeRegistrationFailure(w, err)
			return
		}
		command, err := decode(w, r)
		if err != nil {
			writeRegistrationFailure(w, err)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		result, err := command(ctx, resolve, r.PathValue("storeID"))
		switch {
		case errors.Is(err, ErrSharedVariantUnavailable):
			writeJSON(w, http.StatusConflict, map[string]string{"code": ErrSharedVariantUnavailable.Error()})
		case errors.Is(err, ErrSharedOfferExists):
			writeJSON(w, http.StatusConflict, map[string]string{"code": ErrSharedOfferExists.Error()})
		case err != nil:
			writeRegistrationFailure(w, err)
		default:
			status := http.StatusCreated
			if result.Replay {
				status = http.StatusOK
			}
			writeJSON(w, status, result)
		}
	}), nil
}
