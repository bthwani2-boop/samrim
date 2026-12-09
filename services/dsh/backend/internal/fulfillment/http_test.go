package fulfillment

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/lib/pq"
)

type stubVerifier struct {
	merchantActor  string
	merchantStatus int
	captainActor   string
	captainStatus  int
	lastOp         string
}

func (v *stubVerifier) VerifyMerchant(_ context.Context, _ *http.Request, op string) (string, int) {
	v.lastOp = op
	return v.merchantActor, v.merchantStatus
}

func (v *stubVerifier) VerifyCaptain(_ context.Context, _ *http.Request, op string) (string, int) {
	v.lastOp = op
	return v.captainActor, v.captainStatus
}

type stubRepo struct {
	handoffState   string
	handoffErr     error
	handoffOrderID string
	pickupState    string
	pickupErr      error
	outcomeState   string
	outcomeErr     error
	customerState  string
	customerErr    error
}

func (r *stubRepo) ConfirmStoreHandoff(_ context.Context, _, orderID, _, _, _ string, _ int) (string, error) {
	r.handoffOrderID = orderID
	return r.handoffState, r.handoffErr
}

func (r *stubRepo) CompleteCaptainPickup(_ context.Context, _, _, _, _ string) (string, error) {
	return r.pickupState, r.pickupErr
}

func (r *stubRepo) RecordDeliveryOutcome(_ context.Context, _, _, _, _, _, _ string) (string, error) {
	return r.outcomeState, r.outcomeErr
}

func (r *stubRepo) CompleteCustomerPickup(_ context.Context, _, _, _, _, _, _ string) (string, error) {
	return r.customerState, r.customerErr
}

func TestFulfillmentHTTPHandler(t *testing.T) {
	digest := strings.Repeat("a", 64)
	verifier := &stubVerifier{
		merchantActor:  "merchant-1",
		merchantStatus: http.StatusOK,
		captainActor:   "captain-1",
		captainStatus:  http.StatusOK,
	}
	repo := &stubRepo{
		handoffState:  "HANDOFF_CONFIRMED",
		pickupState:   "PICKED_UP",
		outcomeState:  "DELIVERED",
		customerState: "PICKED_UP_BY_CUSTOMER",
	}
	h := NewHTTPHandler(verifier, repo)

	t.Run("confirm store handoff success and replay", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v1/stores/store-1/orders/order-1/handoff-confirmations",
			strings.NewReader(`{"assignmentId":"assign-0001","operationId":"op-handoff-1","itemCount":2}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"state":"HANDOFF_CONFIRMED"`) {
			t.Fatalf("expected 200 HANDOFF_CONFIRMED, got %d %s", rec.Code, rec.Body.String())
		}
		if rec.Header().Get("Cache-Control") != "no-store" || verifier.lastOp != "confirmMerchantStoreOrderHandoff" || repo.handoffOrderID != "order-1" {
			t.Fatalf("unexpected headers/op/order: %q %q %q", rec.Header().Get("Cache-Control"), verifier.lastOp, repo.handoffOrderID)
		}
	})

	t.Run("captain pickup conflict maps to 409", func(t *testing.T) {
		repo.pickupErr = &pq.Error{Code: "23514"}
		defer func() { repo.pickupErr = nil }()
		req := httptest.NewRequest(http.MethodPost, "/v1/captains/me/assignments/assign-0001/pickup",
			strings.NewReader(`{"operationId":"op-pickup-1","proofDigest":"`+digest+`"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"FULFILLMENT_CONFLICT"`) {
			t.Fatalf("expected 409 FULFILLMENT_CONFLICT, got %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("captain delivery outcome success", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v1/captains/me/assignments/assign-0001/delivery-outcome",
			strings.NewReader(`{"outcome":"DELIVERED","operationId":"op-deliv-1","proofDigest":"`+digest+`","notes":"handed at gate"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"state":"DELIVERED"`) {
			t.Fatalf("expected 200 DELIVERED, got %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("customer pickup forbidden maps to 403", func(t *testing.T) {
		repo.customerErr = &pq.Error{Code: "42501"}
		defer func() { repo.customerErr = nil }()
		req := httptest.NewRequest(http.MethodPost, "/v1/stores/store-1/orders/order-2/customer-pickup",
			strings.NewReader(`{"customerActorId":"cust-1","operationId":"op-cust-1","proofDigest":"`+digest+`"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("method not allowed returns 405 with Allow", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/v1/captains/me/assignments/assign-0001/pickup", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != http.MethodPost {
			t.Fatalf("expected 405 POST, got %d Allow=%q", rec.Code, rec.Header().Get("Allow"))
		}
	})
}

func TestInvalidIdentityRepresentationFailsClosed(t *testing.T) {
	v := &stubVerifier{merchantActor: string([]byte{0xff}), merchantStatus: http.StatusOK}
	repo := &stubRepo{handoffState: "HANDOFF_CONFIRMED"}
	h := NewHTTPHandler(v, repo)
	r := httptest.NewRequest(http.MethodPost, "/v1/stores/store-1/orders/order-1/handoff-confirmations", strings.NewReader(`{"assignmentId":"assign-0001","operationId":"op-handoff-1","itemCount":2}`))
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), `"error":"OWNER_UNAVAILABLE"`) || repo.handoffOrderID != "" {
		t.Fatalf("malformed actor reached repository: %d %s", w.Code, w.Body.String())
	}
}
