package customercart

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

// A Customer cart is a DSH-owned draft. It is neither an Order nor a price,
// stock, fulfillment, or WLT financial reservation.
type Line struct {
	OfferID          string `json:"offerId"`
	VariantID        string `json:"variantId"`
	Name             string `json:"name"`
	Quantity         int64  `json:"quantity"`
	PreviewUnitYER   string `json:"previewUnitYer"`
	PreviewAvailable bool   `json:"previewAvailable"`
}
type Snapshot struct {
	ActorID string `json:"actorId"`
	StoreID string `json:"storeId"`
	Version int64  `json:"version"`
	Lines   []Line `json:"lines"`
}
type Change struct {
	OperationID     string `json:"operationId"`
	ExpectedVersion *int64 `json:"expectedVersion"`
	Lines           []struct {
		OfferID  string `json:"offerId"`
		Quantity int64  `json:"quantity"`
	} `json:"lines"`
}
type ChangeResult struct {
	Cart   Snapshot `json:"cart"`
	Replay bool     `json:"replay"`
}
type Identity interface {
	ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error)
}
type Handler struct {
	db       *sql.DB
	schema   string
	identity Identity
}

// Twenty 64-character offer IDs and a 128-character operation ID can use
// six JSON bytes per ASCII character, plus escaped keys and numeric fields.
const cartCommandMaxBytes = 16 * 1024

func MountRoutes(mux *http.ServeMux, db *sql.DB, schema string, identity Identity) (http.Handler, error) {
	if mux == nil || db == nil || identity == nil || !ownerschema.Isolated(schema) {
		return nil, errors.New("Customer Cart requires isolated DSH owner and Identity")
	}
	h := &Handler{db: db, schema: schema, identity: identity}
	// One native route table binds the HTTP method, owner operation and handler.
	// Group methods by path so rejection advertises only contracted methods,
	// not the implicit HEAD method that ServeMux adds to GET patterns.
	routes := []struct {
		method, path string
		operation    browserCustomerOperation
		handler      http.HandlerFunc
	}{
		{"GET", "/v1/customers/me/multi-store-checkouts/{operationID}", "readCurrentCustomerCheckoutComposition", h.getCheckoutComposition},
		{"POST", "/v1/customers/me/multi-store-checkouts/{operationID}", "recordCurrentCustomerCheckoutComposition", h.createCheckoutComposition},
		{"GET", "/v1/carts", directoryGrant, h.listCarts},
		{"GET", "/v1/carts/{storeID}", detailGrant, h.get},
		{"GET", "/v1/carts/{storeID}/merchandise-estimate", estimateGrant, h.merchandiseEstimate},
		{"GET", "/v1/carts/{storeID}/serviceability", "evaluateCurrentCustomerDeliveryAddress", h.deliveryServiceability},
		{"POST", "/v1/carts/{storeID}/checkout-review", "reviewCurrentCustomerCheckout", h.checkoutReview},
		{"GET", "/v1/carts/{storeID}/checkout-intents", listIntentsGrant, h.listCheckoutIntents},
		{"GET", "/v1/carts/{storeID}/checkout-intents/{operationID}", readIntentGrant, h.getCheckoutIntent},
		{"POST", "/v1/carts/{storeID}/checkout-intents/{operationID}", recordIntentGrant, h.createCheckoutIntent},
		{"PUT", "/v1/carts/{storeID}", replaceGrant, h.put},
		{"GET", "/v1/customers/me/favorite-stores", "listCurrentCustomerFavoriteStores", h.favorites},
		{"GET", "/v1/customers/me/favorite-stores/{storeID}", "getCurrentCustomerFavoriteStore", h.favorites},
		{"PUT", "/v1/customers/me/favorite-stores/{storeID}", "setCurrentCustomerFavoriteStore", h.favorites},
		{"GET", "/v1/addresses", "listCurrentCustomerAddresses", h.listAddresses},
		{"GET", "/v1/addresses/{addressID}", "getCurrentCustomerAddress", h.getAddress},
		{"PUT", "/v1/addresses/{addressID}", "saveCurrentCustomerAddress", h.saveAddress},
	}
	methods := make(map[string]string)
	for _, route := range routes {
		if methods[route.path] != "" {
			methods[route.path] += ", "
		}
		methods[route.path] += route.method
	}
	for _, route := range routes {
		mux.HandleFunc(route.method+" "+route.path, customerRequest(route.method, methods[route.path], route.operation, route.handler))
	}
	return mux, nil
}
func (h *Handler) actor(ctx context.Context, token string) (string, int) {
	if token == "" {
		return "", http.StatusUnauthorized
	}
	if grant, ok := ctx.Value(browserCustomerContext{}).(browserCustomerCredential); ok && grant.token == token {
		owner, ok := h.identity.(browserCustomerResolver)
		if !ok {
			return "", http.StatusServiceUnavailable
		}
		return customerActor(owner.ResolveBrowserOwnerGrant(ctx, token, string(grant.operation)))
	}
	subject, err := h.identity.ResolveCurrentSession(ctx, token)
	return customerActor(subject, err)
}

func customerActor(subject identityaccess.VerifiedActor, err error) (string, int) {
	switch {
	case errors.Is(err, identityaccess.ErrIdentityUnavailable):
		return "", http.StatusServiceUnavailable
	case err != nil:
		return "", http.StatusUnauthorized
	case subject.Role != identityaccess.CustomerRole:
		return "", http.StatusForbidden
	case !identityaccess.ValidActorID(subject.Subject):
		return "", http.StatusUnauthorized
	default:
		return subject.Subject, http.StatusOK
	}
}
func (h *Handler) stillCurrent(ctx context.Context, token, actor string) int {
	current, status := h.actor(ctx, token)
	if status != http.StatusOK {
		return status
	}
	if current != actor {
		return http.StatusUnauthorized
	}
	return http.StatusOK
}

// Owner-derived rejections disclose private resource and command state too.
// Release them only to the same current Customer, never to a revoked or
// switched session. A rejected operation has not attempted a commit.
func (h *Handler) rejectDecision(w http.ResponseWriter, ctx context.Context, token, actor string, status int, code string) {
	if current := h.stillCurrent(ctx, token, actor); current != http.StatusOK {
		jsonwire.WriteJSON(w, current, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, status, map[string]string{"error": code}, jsonwire.PlainErrorResponse)
}

func (h *Handler) begin(ctx context.Context, write bool) (*sql.Tx, error) {
	level := sql.LevelReadCommitted
	if !write {
		level = sql.LevelRepeatableRead
	}
	return h.beginAt(ctx, write, level)
}

func (h *Handler) beginAt(ctx context.Context, write bool, level sql.IsolationLevel) (*sql.Tx, error) {
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: level, ReadOnly: !write})
	if err != nil {
		return nil, err
	}
	// A test schema name and a process toggle do not prove database isolation.
	// Never run Customer draft reads/writes against a protected or donor DB.
	var databaseName, currentRole string
	if err = tx.QueryRowContext(ctx, "SELECT pg_catalog.current_database(), current_user").Scan(&databaseName, &currentRole); err != nil ||
		!ownerschema.IsolatedCheckoutPrincipal(databaseName, currentRole) {
		_ = tx.Rollback()
		return nil, errors.New("Customer Cart requires an isolated DSH database and role")
	}
	return tx, nil
}

func (h *Handler) cartLinesSQL() string {
	schema := pq.QuoteIdentifier(h.schema)
	return `SELECT l.offer_id,o.variant_id,o.name,l.quantity,o.price_yer::text,
    (o.eligible AND o.stock_units >= l.quantity)
    FROM ` + schema + `.customer_cart_lines l
    JOIN ` + schema + `.customer_offer_states o ON o.id=l.offer_id AND o.store_id=l.store_id
    WHERE l.actor_id=$1 AND l.store_id=$2 ORDER BY l.offer_id`
}

func (h *Handler) snapshot(ctx context.Context, tx *sql.Tx, actor, store string) (Snapshot, error) {
	result := Snapshot{ActorID: actor, StoreID: store, Lines: []Line{}}
	err := tx.QueryRowContext(ctx, `SELECT version FROM `+pq.QuoteIdentifier(h.schema)+`.customer_carts WHERE actor_id=$1 AND store_id=$2`, actor, store).Scan(&result.Version)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	// The owner must not publish an out-of-domain revision, including
	// historical rows from a baseline that did not enforce the upper bound.
	if !jsonwire.ValidCounter(result.Version) {
		return Snapshot{}, errors.New("invalid stored Customer Cart revision")
	}
	rows, err := tx.QueryContext(ctx, h.cartLinesSQL(), actor, store)
	if err != nil {
		return result, err
	}
	defer rows.Close()
	for rows.Next() {
		var line Line
		if err = rows.Scan(&line.OfferID, &line.VariantID, &line.Name, &line.Quantity, &line.PreviewUnitYER, &line.PreviewAvailable); err != nil {
			return result, err
		}
		result.Lines = append(result.Lines, line)
	}
	return result, rows.Err()
}
func (h *Handler) get(w http.ResponseWriter, r *http.Request) {
	if !publicid.Valid(r.PathValue("storeID")) || r.URL.RawQuery != "" {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	token := customerCredential(r)
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	actor, status := h.actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	tx, err := h.begin(ctx, false)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()
	value, err := h.snapshot(ctx, tx, actor, r.PathValue("storeID"))
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if err = tx.Commit(); err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if status = h.stillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, value, jsonwire.PlainErrorResponse)
}
func validChange(change Change) bool {
	if !publicid.ValidOperation(change.OperationID) || change.ExpectedVersion == nil || !jsonwire.ValidExpectedCounter(*change.ExpectedVersion) ||
		change.Lines == nil || len(change.Lines) > 20 {
		return false
	}
	seen := map[string]bool{}
	for _, line := range change.Lines {
		if !publicid.Valid(line.OfferID) || line.Quantity < 1 || line.Quantity > 2147483647 || seen[line.OfferID] {
			return false
		}
		seen[line.OfferID] = true
	}
	return true
}
func (h *Handler) put(w http.ResponseWriter, r *http.Request) {
	store := r.PathValue("storeID")
	var change Change
	if !publicid.Valid(store) || !browseraccess.NativeOrAdmitted(r) || jsonwire.DecodeObject(w, r, cartCommandMaxBytes, &change) != nil || !validChange(change) {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	token := customerCredential(r)
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	actor, status := h.actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	// Canonicalize line order for stable replay identity. This is a DSH
	// draft; the client cannot submit prices, actors, variants or totals.
	sort.Slice(change.Lines, func(i, j int) bool { return change.Lines[i].OfferID < change.Lines[j].OfferID })
	material, _ := json.Marshal(change)
	digest := sha256.Sum256(material)
	result, status := h.change(ctx, actor, store, token, change, digest[:])
	if status != 200 {
		switch status {
		case http.StatusConflict:
			h.rejectDecision(w, ctx, token, actor, status, "CART_VERSION_OR_OPERATION_CONFLICT")
		case http.StatusNotFound:
			h.rejectDecision(w, ctx, token, actor, status, "STORE_OR_OFFER_NOT_AVAILABLE")
		case http.StatusUnauthorized, http.StatusForbidden:
			jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED"}, jsonwire.PlainErrorResponse)
		default:
			jsonwire.WriteJSON(w, status, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
		}
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, result, jsonwire.PlainErrorResponse)
}
func (h *Handler) change(ctx context.Context, actor, store, token string, change Change, digest []byte) (ChangeResult, int) {
	tx, err := h.begin(ctx, true)
	if err != nil {
		return ChangeResult{}, 503
	}
	defer tx.Rollback()
	// Admit a draft only against a real Store. Keep the Store key stable
	// through commit and serialize mutations using the existing cart key.
	// A Store that does not exist cannot create a draft or command.
	schema := pq.QuoteIdentifier(h.schema)
	_, err = tx.ExecContext(ctx, `INSERT INTO `+schema+`.customer_carts(actor_id,store_id,version)
        SELECT $1,s.id,0 FROM `+schema+`.stores s WHERE s.id=$2 FOR KEY SHARE OF s
        ON CONFLICT (actor_id,store_id) DO NOTHING`, actor, store)
	if err != nil {
		return ChangeResult{}, http.StatusServiceUnavailable
	}
	var current int64
	err = tx.QueryRowContext(ctx, `SELECT version FROM `+schema+`.customer_carts
        WHERE actor_id=$1 AND store_id=$2 FOR UPDATE`, actor, store).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		return ChangeResult{}, http.StatusNotFound
	}
	if err != nil {
		return ChangeResult{}, http.StatusServiceUnavailable
	}
	// The locked stored revision is authoritative. Corruption is an owner
	// failure, never an optimistic conflict or permission to retry a write.
	if !jsonwire.ValidCounter(current) {
		return ChangeResult{}, http.StatusServiceUnavailable
	}
	var previousDigest []byte
	var previousVersion int64
	err = tx.QueryRowContext(ctx, `SELECT payload_hash,version FROM `+pq.QuoteIdentifier(h.schema)+`.customer_cart_commands
        WHERE actor_id=$1 AND store_id=$2 AND operation_id=$3`, actor, store, change.OperationID).
		Scan(&previousDigest, &previousVersion)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return ChangeResult{}, 503
	}
	if err == nil {
		if !jsonwire.ValidVersion(previousVersion) || previousVersion > current {
			return ChangeResult{}, http.StatusServiceUnavailable
		}
		if !bytes.Equal(previousDigest, digest) || current != previousVersion {
			return ChangeResult{}, 409
		}
		result, readErr := h.snapshot(ctx, tx, actor, store)
		if readErr != nil {
			return ChangeResult{}, 503
		}
		return h.completeChange(ctx, actor, token, ChangeResult{Cart: result, Replay: true}, tx.Commit)
	}
	if current != *change.ExpectedVersion || current == jsonwire.MaxExactInteger {
		return ChangeResult{}, http.StatusConflict
	}
	nextVersion := current + 1
	allowed, err := h.admitCartLines(ctx, tx, actor, store, change)
	if err != nil {
		return ChangeResult{}, http.StatusServiceUnavailable
	}
	if !allowed {
		return ChangeResult{}, http.StatusNotFound
	}
	if _, err = tx.ExecContext(ctx, `DELETE FROM `+pq.QuoteIdentifier(h.schema)+`.customer_cart_lines WHERE actor_id=$1 AND store_id=$2`, actor, store); err != nil {
		return ChangeResult{}, 503
	}
	for _, line := range change.Lines {
		if _, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(h.schema)+`.customer_cart_lines(actor_id,store_id,offer_id,quantity)
            VALUES ($1,$2,$3,$4)`, actor, store, line.OfferID, line.Quantity); err != nil {
			return ChangeResult{}, 503
		}
	}
	if _, err = tx.ExecContext(ctx, `UPDATE `+pq.QuoteIdentifier(h.schema)+`.customer_carts SET version=$3,updated_at=transaction_timestamp()
        WHERE actor_id=$1 AND store_id=$2`, actor, store, nextVersion); err != nil {
		return ChangeResult{}, 503
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(h.schema)+`.customer_cart_commands(actor_id,store_id,operation_id,payload_hash,version)
        VALUES ($1,$2,$3,$4,$5)`, actor, store, change.OperationID, digest, nextVersion); err != nil {
		return ChangeResult{}, 503
	}
	value, err := h.snapshot(ctx, tx, actor, store)
	if err != nil {
		return ChangeResult{}, 503
	}
	return h.completeChange(ctx, actor, token, ChangeResult{Cart: value, Replay: false}, tx.Commit)
}

// admitCartLines checks only a new mutation under the locked actor/Store
// cart. Retaining or reducing existing quantities does not reserve inventory.
// Only the constructor-admitted schema is interpolated, using native quoting;
// the actor, Store, IDs and quantities are all bound parameters.
func (h *Handler) admitCartLines(ctx context.Context, tx *sql.Tx, actor, store string, change Change) (bool, error) {
	if len(change.Lines) == 0 {
		return true, nil
	}
	offerIDs := make([]string, 0, len(change.Lines))
	quantities := make([]int64, 0, len(change.Lines))
	for _, line := range change.Lines {
		offerIDs = append(offerIDs, line.OfferID)
		quantities = append(quantities, line.Quantity)
	}
	var allowed bool
	schema := pq.QuoteIdentifier(h.schema)
	err := tx.QueryRowContext(ctx, `
SELECT EXISTS (
    SELECT 1 FROM `+schema+`.stores s
    JOIN `+schema+`.service_cities c ON c.id=s.city_id
    JOIN `+schema+`.verticals v ON v.id=s.vertical_id
    WHERE s.id=$2 AND s.published AND c.active AND v.active
) AND NOT EXISTS (
    SELECT 1 FROM unnest($3::text[], $4::bigint[]) AS desired(offer_id, quantity)
    LEFT JOIN `+schema+`.customer_cart_lines previous
      ON previous.actor_id=$1 AND previous.store_id=$2 AND previous.offer_id=desired.offer_id
    WHERE desired.quantity > COALESCE(previous.quantity, 0)
      AND NOT EXISTS (
        SELECT 1 FROM `+schema+`.customer_offer_states o
        WHERE o.id=desired.offer_id AND o.store_id=$2 AND o.eligible AND o.stock_units>=desired.quantity
      )
)`, actor, store, pq.Array(offerIDs), pq.Array(quantities)).Scan(&allowed)
	return allowed, err
}

// Both a new draft mutation and an exact replay publish a private receipt.
// Check current Identity on both sides of the native transaction commit.
// Once commit has been attempted, an unavailable or changed session must
// never be represented as a definite rejection or expose the old receipt;
// the Customer reconciles the original operation identity.
func (h *Handler) completeChange(ctx context.Context, actor, token string, result ChangeResult, commit func() error) (ChangeResult, int) {
	if status := h.stillCurrent(ctx, token, actor); status != http.StatusOK {
		return ChangeResult{}, status
	}
	if commit() != nil {
		return ChangeResult{}, http.StatusServiceUnavailable
	}
	if status := h.stillCurrent(ctx, token, actor); status != http.StatusOK {
		return ChangeResult{}, http.StatusServiceUnavailable
	}
	return result, http.StatusOK
}
