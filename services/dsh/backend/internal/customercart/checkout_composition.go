package customercart

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

const maxCompositionChildren = 20

var parentCheckoutIDRule = regexp.MustCompile("^multi-checkout-[a-f0-9]{32}$")

type compositionChild struct {
	StoreID     string `json:"storeId"`
	OperationID string `json:"operationId"`
}
type compositionInput struct {
	Children []compositionChild `json:"children"`
}
type checkoutComposition struct {
	ParentCheckoutID string                  `json:"parentCheckoutId"`
	ActorID          string                  `json:"actorId"`
	OperationID      string                  `json:"operationId"`
	Children         []checkoutIntentReceipt `json:"children"`
	Status           string                  `json:"status"`
}

func canonicalComposition(children []compositionChild) bool {
	if len(children) < 2 || len(children) > maxCompositionChildren {
		return false
	}
	operations := make(map[string]bool, len(children))
	for _, c := range children {
		if !publicid.Valid(c.StoreID) || !publicid.ValidOperation(c.OperationID) || operations[c.OperationID] {
			return false
		}
		operations[c.OperationID] = true
	}
	sort.Slice(children, func(i, j int) bool { return children[i].StoreID < children[j].StoreID })
	for i := 1; i < len(children); i++ {
		if children[i-1].StoreID == children[i].StoreID {
			return false
		}
	}
	return true
}

func compositionMatches(result checkoutComposition, children []compositionChild) bool {
	if len(result.Children) != len(children) {
		return false
	}
	for i, c := range children {
		if result.Children[i].StoreID != c.StoreID || result.Children[i].OperationID != c.OperationID {
			return false
		}
	}
	return true
}

func (h *Handler) compositionTables() (string, string) {
	schema := pq.QuoteIdentifier(h.Schema())
	return schema + ".checkout_compositions", schema + ".checkout_composition_children"
}

func (h *Handler) readComposition(ctx context.Context, tx *sql.Tx, actor, operation string) (checkoutComposition, error) {
	parents, children := h.compositionTables()
	result := checkoutComposition{ActorID: actor, OperationID: operation, Status: "COMPOSITION_RECORDED"}
	var count int
	err := tx.QueryRowContext(ctx, "SELECT parent_checkout_id,child_count FROM "+parents+" WHERE actor_id=$1 AND operation_id=$2", actor, operation).Scan(&result.ParentCheckoutID, &count)
	if err != nil {
		return checkoutComposition{}, err
	}
	invalid := errors.New("invalid stored checkout composition")
	if !parentCheckoutIDRule.MatchString(result.ParentCheckoutID) || count < 2 || count > maxCompositionChildren {
		return checkoutComposition{}, invalid
	}
	rows, err := tx.QueryContext(ctx, "SELECT store_id,child_operation_id FROM "+children+" WHERE parent_checkout_id=$1 AND actor_id=$2 ORDER BY store_id COLLATE \"C\" LIMIT $3", result.ParentCheckoutID, actor, maxCompositionChildren+1)
	if err != nil {
		return checkoutComposition{}, err
	}
	refs := make([]compositionChild, 0, count)
	for rows.Next() {
		var child compositionChild
		if err = rows.Scan(&child.StoreID, &child.OperationID); err != nil {
			rows.Close()
			return checkoutComposition{}, err
		}
		refs = append(refs, child)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return checkoutComposition{}, err
	}
	if len(refs) != count || !canonicalComposition(refs) {
		return checkoutComposition{}, invalid
	}
	result.Children = make([]checkoutIntentReceipt, 0, count)
	for _, ref := range refs {
		receipt, _, err := h.readIntent(ctx, tx, actor, ref.OperationID)
		// A broken relation is unavailable, never an absent parent.
		if err != nil || receipt.StoreID != ref.StoreID {
			return checkoutComposition{}, invalid
		}
		result.Children = append(result.Children, receipt)
	}
	return result, nil
}

func validCompositionSelector(r *http.Request) bool {
	return r.URL.RawQuery == "" && publicid.ValidOperation(r.PathValue("operationID"))
}

func (h *Handler) getCheckoutComposition(w http.ResponseWriter, r *http.Request) {
	if !validCompositionSelector(r) {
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
	receipt, err := h.readComposition(ctx, tx, actor, r.PathValue("operationID"))
	if errors.Is(err, sql.ErrNoRows) {
		h.RejectDecision(w, ctx, token, actor, 404, "CHECKOUT_COMPOSITION_NOT_FOUND")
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

// Parent records only immutable composition of existing single-Store intents.
// No quote, inventory claim, WLT effect, Order or combined amount is created.
func (h *Handler) createCheckoutComposition(w http.ResponseWriter, r *http.Request) {
	var input compositionInput
	// 20 pairs of escaped ASCII selectors and keys fit inside 32 KiB.
	if !validCompositionSelector(r) || !browseraccess.NativeOrAdmitted(r) || jsonwire.DecodeObject(w, r, 32*1024, &input) != nil || !canonicalComposition(input.Children) {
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
	operation := r.PathValue("operationID")
	tx, err := h.beginCheckoutIntent(ctx, true)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()
	receipt, err := h.readComposition(ctx, tx, actor, operation)
	switch {
	case err == nil:
		if !compositionMatches(receipt, input.Children) {
			h.RejectDecision(w, ctx, token, actor, 409, "CHECKOUT_COMPOSITION_CONFLICT")
			return
		}
	case errors.Is(err, sql.ErrNoRows):
		parents, children := h.compositionTables()
		// Read all original children and membership before attempting any write.
		// Unique constraints independently enforce exclusivity under concurrent writers.
		for _, ref := range input.Children {
			child, _, readErr := h.readIntent(ctx, tx, actor, ref.OperationID)
			if errors.Is(readErr, sql.ErrNoRows) || (readErr == nil && child.StoreID != ref.StoreID) {
				h.RejectDecision(w, ctx, token, actor, 409, "CHECKOUT_COMPOSITION_CONFLICT")
				return
			}
			if readErr != nil {
				jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
				return
			}
			var used bool
			if err = tx.QueryRowContext(ctx, "SELECT EXISTS (SELECT 1 FROM "+children+" WHERE actor_id=$1 AND child_operation_id=$2)", actor, ref.OperationID).Scan(&used); err != nil {
				jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
				return
			}
			if used {
				h.RejectDecision(w, ctx, token, actor, 409, "CHECKOUT_COMPOSITION_CONFLICT")
				return
			}
		}
		var random [16]byte
		if _, err = rand.Read(random[:]); err != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
			return
		}
		parent := "multi-checkout-" + hex.EncodeToString(random[:])
		count := len(input.Children)
		if _, err = tx.ExecContext(ctx, "INSERT INTO "+parents+"(parent_checkout_id,actor_id,operation_id,child_count) VALUES($1,$2,$3,$4)", parent, actor, operation, count); err != nil {
			jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
			return
		}
		for i, ref := range input.Children {
			if _, err = tx.ExecContext(ctx, "INSERT INTO "+children+"(parent_checkout_id,actor_id,child_count,position,store_id,child_operation_id) VALUES($1,$2,$3,$4,$5,$6)", parent, actor, count, i+1, ref.StoreID, ref.OperationID); err != nil {
				jsonwire.WriteJSON(w, 503, map[string]string{"error": "OPERATION_RESULT_UNKNOWN"}, jsonwire.PlainErrorResponse)
				return
			}
		}
		receipt, err = h.readComposition(ctx, tx, actor, operation)
		if err != nil || receipt.ParentCheckoutID != parent || !compositionMatches(receipt, input.Children) {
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
