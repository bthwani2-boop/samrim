package fulfillment

import (
	"context"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"net/http"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

const (
	storesPrefix             = "/v1/stores/"
	captainAssignmentsPrefix = "/v1/captains/me/assignments/"
)

// AccessVerifier authenticates Merchant or Captain Identity credentials for a specific DSH operation.
type AccessVerifier interface {
	VerifyMerchant(ctx context.Context, r *http.Request, operation string) (actorID string, status int)
	VerifyCaptain(ctx context.Context, r *http.Request, operation string) (actorID string, status int)
}

// Repository abstracts canonical DSH fulfillment custody and completion SQL persistence.
type Repository interface {
	ConfirmStoreHandoff(ctx context.Context, assignmentID, orderID, storeID, actorID, operationID string, itemCount int) (string, error)
	CompleteCaptainPickup(ctx context.Context, assignmentID, captainActorID, operationID, proofDigest string) (string, error)
	RecordDeliveryOutcome(ctx context.Context, assignmentID, captainActorID, outcome, operationID, proofDigest, notes string) (string, error)
	CompleteCustomerPickup(ctx context.Context, orderID, storeID, customerActorID, releasedByActorID, operationID, proofDigest string) (string, error)
}

type HTTPHandler struct {
	verifier AccessVerifier
	repo     Repository
}

func NewHTTPHandler(verifier AccessVerifier, repo Repository) http.Handler {
	return &HTTPHandler{verifier: verifier, repo: repo}
}

type handoffBody struct {
	AssignmentID string `json:"assignmentId"`
	OperationID  string `json:"operationId"`
	ItemCount    int    `json:"itemCount"`
}

type pickupBody struct {
	OperationID string `json:"operationId"`
	ProofDigest string `json:"proofDigest"`
}

type deliveryOutcomeBody struct {
	Outcome     string `json:"outcome"`
	OperationID string `json:"operationId"`
	ProofDigest string `json:"proofDigest"`
	Notes       string `json:"notes"`
}

type customerPickupBody struct {
	CustomerActorID string `json:"customerActorId"`
	OperationID     string `json:"operationId"`
	ProofDigest     string `json:"proofDigest"`
}

func parseStoreOrderSuffix(path, suffix string) (storeID, orderID string, ok bool) {
	if !strings.HasPrefix(path, storesPrefix) || !strings.HasSuffix(path, suffix) {
		return "", "", false
	}
	mid := strings.TrimSuffix(strings.TrimPrefix(path, storesPrefix), suffix)
	parts := strings.Split(mid, "/orders/")
	if len(parts) != 2 || strings.Contains(parts[0], "/") || strings.Contains(parts[1], "/") {
		return "", "", false
	}
	return parts[0], parts[1], true
}

func (h *HTTPHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if h == nil || h.verifier == nil || h.repo == nil {
		jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	if r.URL == nil || r.URL.RawPath != "" || r.URL.RawQuery != "" || r.URL.ForceQuery {
		jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	path := r.URL.Path

	if storeID, orderID, ok := parseStoreOrderSuffix(path, "/handoff-confirmations"); ok {
		if !publicid.Valid(storeID) || !publicid.ValidFulfillmentOrder(orderID) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			jsonwire.WriteOwnerError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body handoffBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "assignmentId", "operationId", "itemCount"); err != nil {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !publicid.ValidFulfillmentReference(body.AssignmentID) || !publicid.ValidOperation(body.OperationID) || body.ItemCount < 1 || body.ItemCount > 10000 {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyMerchant(r.Context(), r, "confirmMerchantStoreOrderHandoff")
		if status != http.StatusOK || !identityaccess.ValidActorID(actorID) {
			jsonwire.WriteOwnerAuthStatus(w, status)
			return
		}
		state, err := h.repo.ConfirmStoreHandoff(r.Context(), body.AssignmentID, orderID, storeID, actorID, body.OperationID, body.ItemCount)
		if err != nil {
			jsonwire.WriteOwnerCommandFailure(w, err, "FULFILLMENT_CONFLICT")
			return
		}
		if state != "HANDOFF_CONFIRMED" && state != "REPLAYED" {
			jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "storeId": storeID, "orderId": orderID, "assignmentId": body.AssignmentID, "state": state,
		})
		return
	}

	if storeID, orderID, ok := parseStoreOrderSuffix(path, "/customer-pickup"); ok {
		if !publicid.Valid(storeID) || !publicid.ValidFulfillmentOrder(orderID) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			jsonwire.WriteOwnerError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body customerPickupBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "customerActorId", "operationId", "proofDigest"); err != nil {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !identityaccess.ValidActorID(body.CustomerActorID) || !publicid.ValidOperation(body.OperationID) || !digestPattern.MatchString(body.ProofDigest) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyMerchant(r.Context(), r, "completeMerchantStoreCustomerPickup")
		if status != http.StatusOK || !identityaccess.ValidActorID(actorID) {
			jsonwire.WriteOwnerAuthStatus(w, status)
			return
		}
		state, err := h.repo.CompleteCustomerPickup(r.Context(), orderID, storeID, body.CustomerActorID, actorID, body.OperationID, body.ProofDigest)
		if err != nil {
			jsonwire.WriteOwnerCommandFailure(w, err, "FULFILLMENT_CONFLICT")
			return
		}
		if state != "PICKED_UP_BY_CUSTOMER" && state != "REPLAYED" {
			jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "storeId": storeID, "orderId": orderID, "customerActorId": body.CustomerActorID, "state": state,
		})
		return
	}

	if strings.HasPrefix(path, captainAssignmentsPrefix) && strings.HasSuffix(path, "/pickup") {
		assignmentID := strings.TrimSuffix(strings.TrimPrefix(path, captainAssignmentsPrefix), "/pickup")
		if !publicid.ValidFulfillmentReference(assignmentID) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			jsonwire.WriteOwnerError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body pickupBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "operationId", "proofDigest"); err != nil {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !publicid.ValidOperation(body.OperationID) || !digestPattern.MatchString(body.ProofDigest) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "completeCurrentCaptainOrderPickup")
		if status != http.StatusOK || !identityaccess.ValidActorID(actorID) {
			jsonwire.WriteOwnerAuthStatus(w, status)
			return
		}
		state, err := h.repo.CompleteCaptainPickup(r.Context(), assignmentID, actorID, body.OperationID, body.ProofDigest)
		if err != nil {
			jsonwire.WriteOwnerCommandFailure(w, err, "FULFILLMENT_CONFLICT")
			return
		}
		if state != "PICKED_UP" && state != "REPLAYED" {
			jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "assignmentId": assignmentID, "state": state,
		})
		return
	}

	if strings.HasPrefix(path, captainAssignmentsPrefix) && strings.HasSuffix(path, "/delivery-outcome") {
		assignmentID := strings.TrimSuffix(strings.TrimPrefix(path, captainAssignmentsPrefix), "/delivery-outcome")
		if !publicid.ValidFulfillmentReference(assignmentID) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			jsonwire.WriteOwnerError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body deliveryOutcomeBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "outcome", "operationId", "proofDigest", "notes"); err != nil {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if (body.Outcome != "DELIVERED" && body.Outcome != "FAILED_RETURNED_TO_STORE") ||
			!publicid.ValidOperation(body.OperationID) || !digestPattern.MatchString(body.ProofDigest) || !validNotes(body.Notes) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "recordCurrentCaptainDeliveryOutcome")
		if status != http.StatusOK || !identityaccess.ValidActorID(actorID) {
			jsonwire.WriteOwnerAuthStatus(w, status)
			return
		}
		state, err := h.repo.RecordDeliveryOutcome(r.Context(), assignmentID, actorID, body.Outcome, body.OperationID, body.ProofDigest, body.Notes)
		if err != nil {
			jsonwire.WriteOwnerCommandFailure(w, err, "FULFILLMENT_CONFLICT")
			return
		}
		if state != "DELIVERED" && state != "FAILED_RETURNED_TO_STORE" && state != "REPLAYED" {
			jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "assignmentId": assignmentID, "outcome": body.Outcome, "state": state,
		})
		return
	}

	jsonwire.WriteOwnerError(w, http.StatusNotFound, "NOT_FOUND")
}
