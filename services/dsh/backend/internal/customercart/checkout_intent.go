package customercart

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
)

// The immutable receipt identifies a purchase intent, not a payable quote,
// stock reservation, payment allocation, or confirmed Order. In particular,
// this receipt cannot authorize any WLT effect.
type checkoutIntentReceipt struct {
	CheckoutID       string `json:"checkoutId"`
	OperationID      string `json:"operationId"`
	ActorID          string `json:"actorId"`
	StoreID          string `json:"storeId"`
	CartVersion      int64  `json:"cartVersion"`
	SalesChannel     string `json:"salesChannel"`
	RecipientPurpose string `json:"recipientPurpose"`
	FulfillmentMode  string `json:"fulfillmentMode"`
	Status           string `json:"status"`
}

const intentRecorded = "INTENT_RECORDED"

var checkoutIDRule = regexp.MustCompile(`^checkout-[a-f0-9]{32}$`)

func validIntentSelector(r *http.Request) bool {
	return r.URL.RawQuery == "" &&
		publicid.Valid(r.PathValue("storeID")) && publicid.ValidOperation(r.PathValue("operationID"))
}

// Hash the admitted typed selection, not the incoming JSON byte sequence.
// Do not store or expose recipient contact in a pre-quote intent.
func intentDigest(input checkoutReviewInput) ([32]byte, error) {
	data, err := json.Marshal(input)
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(append([]byte("dsh-checkout-intent-v1:"), data...)), nil
}

func (h *Handler) beginCheckoutIntent(ctx context.Context, write bool) (*sql.Tx, error) {
	tx, err := h.BeginAt(ctx, write, sql.LevelRepeatableRead)
	if err != nil {
		return nil, err
	}
	if err = ownerschema.BindTransaction(ctx, tx, h.Schema()); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

const intentColumns = "checkout_id,operation_id,actor_id,store_id,cart_version,sales_channel,recipient_purpose,fulfillment_mode,request_hash"

func scanIntent(row interface{ Scan(...any) error }, actor string) (checkoutIntentReceipt, []byte, error) {
	var result checkoutIntentReceipt
	var digest []byte
	err := row.Scan(&result.CheckoutID, &result.OperationID, &result.ActorID, &result.StoreID, &result.CartVersion, &result.SalesChannel, &result.RecipientPurpose, &result.FulfillmentMode, &digest)
	if err != nil {
		return checkoutIntentReceipt{}, nil, err
	}
	if !checkoutIDRule.MatchString(result.CheckoutID) || result.ActorID != actor || !publicid.ValidOperation(result.OperationID) ||
		!publicid.Valid(result.StoreID) || !jsonwire.ValidVersion(result.CartVersion) || len(digest) != sha256.Size ||
		(result.SalesChannel != "DIRECT" && result.SalesChannel != "MARKETPLACE") ||
		(result.RecipientPurpose != "SELF" && result.RecipientPurpose != "OTHER") ||
		(result.FulfillmentMode != "CUSTOMER_PICKUP" && result.FulfillmentMode != "PARTNER_CAPTAIN" && result.FulfillmentMode != "BTHWANI_CAPTAIN") {
		return checkoutIntentReceipt{}, nil, errors.New("invalid stored checkout intent")
	}
	result.Status = intentRecorded
	return result, digest, nil
}

func (h *Handler) readIntent(ctx context.Context, tx *sql.Tx, actor, operation string) (checkoutIntentReceipt, []byte, error) {
	result, digest, err := scanIntent(tx.QueryRowContext(ctx, "SELECT "+intentColumns+" FROM checkout_intents WHERE actor_id=$1 AND operation_id=$2", actor, operation), actor)
	if err == nil && result.OperationID != operation {
		return checkoutIntentReceipt{}, nil, errors.New("invalid checkout operation binding")
	}
	return result, digest, err
}

const checkoutIntentPageLimit = 20

type checkoutIntentPage struct {
	ActorID    string                  `json:"actorId"`
	StoreID    string                  `json:"storeId"`
	Intents    []checkoutIntentReceipt `json:"intents"`
	NextCursor string                  `json:"nextCursor,omitempty"`
}

// List only immutable receipts belonging to the current Customer and Store.
// A page is historical evidence, not an active attempt selection or a verdict
// about an in-flight command. No receipt grants financial authority.
func (h *Handler) listCheckoutIntents(w http.ResponseWriter, r *http.Request) {
	store := r.PathValue("storeID")
	query, err := url.ParseQuery(r.URL.RawQuery)
	if !publicid.Valid(store) || err != nil ||
		len(query) > 1 || (len(query) != 0 && (len(query["after"]) != 1 || !publicid.ValidOperation(query.Get("after")))) {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	token := customeraccess.Credential(r)
	actor, status := h.Actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	tx, err := h.beginCheckoutIntent(ctx, false)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()
	after := query.Get("after")
	rows, err := tx.QueryContext(ctx, "SELECT "+intentColumns+" FROM checkout_intents"+
		" WHERE actor_id=$1 AND store_id=$2 AND operation_id COLLATE \"C\">$3 ORDER BY operation_id COLLATE \"C\" LIMIT $4", actor, store, after, checkoutIntentPageLimit+1)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	page := checkoutIntentPage{ActorID: actor, StoreID: store, Intents: []checkoutIntentReceipt{}}
	for rows.Next() {
		receipt, _, scanErr := scanIntent(rows, actor)
		if scanErr != nil || receipt.StoreID != store || receipt.OperationID <= after {
			rows.Close()
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		page.Intents = append(page.Intents, receipt)
		after = receipt.OperationID
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if len(page.Intents) > checkoutIntentPageLimit {
		page.Intents = page.Intents[:checkoutIntentPageLimit]
		page.NextCursor = page.Intents[checkoutIntentPageLimit-1].OperationID
	}
	if tx.Commit() != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, page, jsonwire.PlainErrorResponse)
}

func (h *Handler) getCheckoutIntent(w http.ResponseWriter, r *http.Request) {
	if !validIntentSelector(r) {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	token := customeraccess.Credential(r)
	actor, status := h.Actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	tx, err := h.beginCheckoutIntent(ctx, false)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()
	receipt, _, err := h.readIntent(ctx, tx, actor, r.PathValue("operationID"))
	if errors.Is(err, sql.ErrNoRows) || (err == nil && receipt.StoreID != r.PathValue("storeID")) {
		h.RejectDecision(w, ctx, token, actor, 404, "CHECKOUT_INTENT_NOT_FOUND")
		return
	}
	if err != nil || tx.Commit() != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, receipt, jsonwire.PlainErrorResponse)
}

func (h *Handler) createCheckoutIntent(w http.ResponseWriter, r *http.Request) {
	if !validIntentSelector(r) {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	input, valid := decodeCheckoutReview(w, r)
	if !valid {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 6*time.Second)
	defer cancel()
	token := customeraccess.Credential(r)
	actor, status := h.Actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	store, operation := r.PathValue("storeID"), r.PathValue("operationID")
	digest, err := intentDigest(input)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}

	// The review and identity binding use one owner snapshot. Concurrent
	// first writes can lose a repeatable-read serialization race; an
	// uncertain result requires reading/replaying the same operation ID.
	tx, err := h.beginCheckoutIntent(ctx, true)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()
	receipt, previous, err := h.readIntent(ctx, tx, actor, operation)
	switch {
	case err == nil:
		if receipt.StoreID != store || !bytes.Equal(previous, digest[:]) {
			h.RejectDecision(w, ctx, token, actor, 409, "CHECKOUT_INTENT_CONFLICT")
			return
		}
	case errors.Is(err, sql.ErrNoRows):
		review, code, err := h.readCheckoutReview(ctx, tx, actor, store, input)
		if err != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		if code != "" {
			h.RejectDecision(w, ctx, token, actor, 409, code)
			return
		}
		if review.Delivery != nil && review.Delivery.Status != "SERVICEABLE" {
			h.RejectDecision(w, ctx, token, actor, 409, "ADDRESS_UNSERVICEABLE")
			return
		}

		// DSH generates the globally unique identity used by future WLT
		// operations. The client operation ID is unique only per actor.
		var random [16]byte
		if _, err = rand.Read(random[:]); err != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		checkout := "checkout-" + hex.EncodeToString(random[:])
		_, err = tx.ExecContext(ctx, "INSERT INTO checkout_intents "+
			"(checkout_id,operation_id,actor_id,store_id,cart_version,sales_channel,recipient_purpose,fulfillment_mode,request_hash) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
			checkout, operation, actor, store, input.ExpectedCartVersion, input.SalesChannel, input.RecipientPurpose, input.FulfillmentMode, digest[:])
		if err != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
			return
		}
		receipt, previous, err = h.readIntent(ctx, tx, actor, operation)
		if err != nil || receipt.CheckoutID != checkout || receipt.StoreID != store || !bytes.Equal(previous, digest[:]) {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
			return
		}
	default:
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
		return
	}

	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if tx.Commit() != nil || h.StillCurrent(ctx, token, actor) != 200 {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, receipt, jsonwire.PlainErrorResponse)
}
