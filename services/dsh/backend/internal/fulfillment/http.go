package fulfillment

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/lib/pq"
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

func writeError(w http.ResponseWriter, status int, code string) {
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	jsonwire.WriteJSON(w, status, map[string]string{"error": code}, jsonwire.ErrorResponse)
}

func writeAuthStatus(w http.ResponseWriter, status int) {
	switch status {
	case http.StatusUnauthorized:
		writeError(w, http.StatusUnauthorized, "UNAUTHORIZED")
	case http.StatusForbidden:
		writeError(w, http.StatusForbidden, "FORBIDDEN")
	default:
		writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	}
}

func writeSQLFailure(w http.ResponseWriter, err error) {
	var pqErr *pq.Error
	if errors.As(err, &pqErr) {
		switch string(pqErr.Code) {
		case "42501":
			writeError(w, http.StatusForbidden, "FORBIDDEN")
			return
		case "23505", "23514":
			writeError(w, http.StatusConflict, "FULFILLMENT_CONFLICT")
			return
		}
	}
	writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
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
		writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	if r.URL == nil || r.URL.RawPath != "" || r.URL.RawQuery != "" || r.URL.ForceQuery {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	path := r.URL.Path

	if storeID, orderID, ok := parseStoreOrderSuffix(path, "/handoff-confirmations"); ok {
		if !storePattern.MatchString(storeID) || !orderPattern.MatchString(orderID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body handoffBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "assignmentId", "operationId", "itemCount"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !idPattern.MatchString(body.AssignmentID) || !idPattern.MatchString(body.OperationID) || body.ItemCount < 1 || body.ItemCount > 10000 {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyMerchant(r.Context(), r, "confirmMerchantStoreOrderHandoff")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.ConfirmStoreHandoff(r.Context(), body.AssignmentID, orderID, storeID, actorID, body.OperationID, body.ItemCount)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "HANDOFF_CONFIRMED" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "storeId": storeID, "orderId": orderID, "assignmentId": body.AssignmentID, "state": state,
		})
		return
	}

	if storeID, orderID, ok := parseStoreOrderSuffix(path, "/customer-pickup"); ok {
		if !storePattern.MatchString(storeID) || !orderPattern.MatchString(orderID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body customerPickupBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "customerActorId", "operationId", "proofDigest"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !validActorID(body.CustomerActorID) || !idPattern.MatchString(body.OperationID) || !digestPattern.MatchString(body.ProofDigest) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyMerchant(r.Context(), r, "completeMerchantStoreCustomerPickup")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.CompleteCustomerPickup(r.Context(), orderID, storeID, body.CustomerActorID, actorID, body.OperationID, body.ProofDigest)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "PICKED_UP_BY_CUSTOMER" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "storeId": storeID, "orderId": orderID, "customerActorId": body.CustomerActorID, "state": state,
		})
		return
	}

	if strings.HasPrefix(path, captainAssignmentsPrefix) && strings.HasSuffix(path, "/pickup") {
		assignmentID := strings.TrimSuffix(strings.TrimPrefix(path, captainAssignmentsPrefix), "/pickup")
		if !idPattern.MatchString(assignmentID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body pickupBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "operationId", "proofDigest"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !idPattern.MatchString(body.OperationID) || !digestPattern.MatchString(body.ProofDigest) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "completeCurrentCaptainOrderPickup")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.CompleteCaptainPickup(r.Context(), assignmentID, actorID, body.OperationID, body.ProofDigest)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "PICKED_UP" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "assignmentId": assignmentID, "state": state,
		})
		return
	}

	if strings.HasPrefix(path, captainAssignmentsPrefix) && strings.HasSuffix(path, "/delivery-outcome") {
		assignmentID := strings.TrimSuffix(strings.TrimPrefix(path, captainAssignmentsPrefix), "/delivery-outcome")
		if !idPattern.MatchString(assignmentID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body deliveryOutcomeBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "outcome", "operationId", "proofDigest", "notes"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if (body.Outcome != "DELIVERED" && body.Outcome != "FAILED_RETURNED_TO_STORE") ||
			!idPattern.MatchString(body.OperationID) || !digestPattern.MatchString(body.ProofDigest) || !validNotes(body.Notes) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "recordCurrentCaptainDeliveryOutcome")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.RecordDeliveryOutcome(r.Context(), assignmentID, actorID, body.Outcome, body.OperationID, body.ProofDigest, body.Notes)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "DELIVERED" && state != "FAILED_RETURNED_TO_STORE" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "assignmentId": assignmentID, "outcome": body.Outcome, "state": state,
		})
		return
	}

	writeError(w, http.StatusNotFound, "NOT_FOUND")
}
