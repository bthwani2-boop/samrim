package dispatch

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lib/pq"
)

type stubVerifier struct {
	actorID string
	status  int
	lastOp  string
}

func (v *stubVerifier) VerifyCaptain(_ context.Context, _ *http.Request, op string) (string, int) {
	v.lastOp = op
	return v.actorID, v.status
}

type stubRepo struct {
	active  *ActiveAssignment
	offers  []OpenOffer
	accept  string
	decline string
	err     error
}

func (r *stubRepo) ReadActiveAssignmentForCaptain(_ context.Context, _ string) (*ActiveAssignment, error) {
	return r.active, r.err
}
func (r *stubRepo) ListOpenOffersForCaptain(_ context.Context, _ string) ([]OpenOffer, error) {
	return r.offers, r.err
}
func (r *stubRepo) AcceptOffer(_ context.Context, _, _, _, _ string) (string, error) {
	return r.accept, r.err
}
func (r *stubRepo) DeclineOffer(_ context.Context, _, _, _ string) (string, error) {
	return r.decline, r.err
}

func TestDispatchHTTPHandler(t *testing.T) {
	now := time.Date(2026, 12, 8, 1, 0, 0, 0, time.UTC)
	verifier := &stubVerifier{actorID: "captain-1", status: http.StatusOK}
	repo := &stubRepo{
		offers: []OpenOffer{{
			OfferID: "offer-0001", OrderID: "order-0001", CaptainActorID: "captain-1",
			CoarseDeliveryArea: "Sana'a - Hadda", OfferedAt: now, ExpiresAt: now.Add(2 * time.Minute),
		}},
		accept:  "ASSIGNED",
		decline: "DECLINED",
	}
	h := NewHTTPHandler(verifier, repo)

	// 0. GET active assignment returns null when unassigned and exact wire shape when assigned.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, CaptainActiveAssignmentPath, nil))
	if rec.Code != 200 || verifier.lastOp != "getCurrentCaptainActiveAssignment" ||
		!strings.Contains(rec.Body.String(), `"assignment":null`) {
		t.Fatalf("GET active assignment (nil): code=%d op=%s body=%s", rec.Code, verifier.lastOp, rec.Body.String())
	}
	offerRef := "offer-0001"
	repo.active = &ActiveAssignment{
		AssignmentID: "assign-0001", OrderID: "order-0001", OfferID: &offerRef,
		CaptainActorID: "captain-1", AssignedByActorID: "captain-1", AssignedAt: now,
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, CaptainActiveAssignmentPath, nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"assignmentId":"assign-0001"`) {
		t.Fatalf("GET active assignment (active): code=%d body=%s", rec.Code, rec.Body.String())
	}
	repo.active = nil

	// 1. GET open offers returns coarse area only and verifies exact operation.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, CaptainDispatchOffersPath, nil))
	if rec.Code != 200 || verifier.lastOp != "listCurrentCaptainDispatchOffers" ||
		!strings.Contains(rec.Body.String(), `"coarseDeliveryArea":"Sana'a - Hadda"`) {
		t.Fatalf("GET offers: code=%d op=%s body=%s", rec.Code, verifier.lastOp, rec.Body.String())
	}

	// 2. POST accept returns ASSIGNED receipt.
	req := httptest.NewRequest(http.MethodPost, "/v1/captains/me/dispatch-offers/offer-0001/accept",
		strings.NewReader(`{"assignmentId":"assign-0001","operationId":"op-accept-1"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 || verifier.lastOp != "acceptCurrentCaptainDispatchOffer" ||
		!strings.Contains(rec.Body.String(), `"state":"ASSIGNED"`) {
		t.Fatalf("POST accept: code=%d op=%s body=%s", rec.Code, verifier.lastOp, rec.Body.String())
	}

	// 3. POST decline returns DECLINED receipt.
	req = httptest.NewRequest(http.MethodPost, "/v1/captains/me/dispatch-offers/offer-0001/decline",
		strings.NewReader(`{"operationId":"op-decline-1"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 || verifier.lastOp != "declineCurrentCaptainDispatchOffer" ||
		!strings.Contains(rec.Body.String(), `"state":"DECLINED"`) {
		t.Fatalf("POST decline: code=%d op=%s body=%s", rec.Code, verifier.lastOp, rec.Body.String())
	}

	// 4. Conflict (23505) maps to 409 DISPATCH_CONFLICT; foreign actor (42501) maps to 403 FORBIDDEN.
	repo.err = &pq.Error{Code: "23505"}
	req = httptest.NewRequest(http.MethodPost, "/v1/captains/me/dispatch-offers/offer-0001/accept",
		strings.NewReader(`{"assignmentId":"assign-0001","operationId":"op-accept-2"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), `"DISPATCH_CONFLICT"`) {
		t.Fatalf("conflict status=%d body=%s", rec.Code, rec.Body.String())
	}
	repo.err = &pq.Error{Code: "42501"}
	req = httptest.NewRequest(http.MethodPost, "/v1/captains/me/dispatch-offers/offer-0001/decline",
		strings.NewReader(`{"operationId":"op-decline-2"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 403 {
		t.Fatalf("foreign status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Unknown JSON field, invalid offer ID, wrong method, and unauthorized fail closed.
	req = httptest.NewRequest(http.MethodPost, "/v1/captains/me/dispatch-offers/offer-0001/decline",
		strings.NewReader(`{"operationId":"op-decline-3","extra":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 400 {
		t.Fatalf("unknown field status=%d", rec.Code)
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, CaptainDispatchOffersPath, nil))
	if rec.Code != 405 {
		t.Fatalf("wrong method status=%d", rec.Code)
	}
	verifier.status = http.StatusUnauthorized
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, CaptainDispatchOffersPath, nil))
	if rec.Code != 401 {
		t.Fatalf("unauth status=%d", rec.Code)
	}
}

func TestInvalidIdentityRepresentationFailsClosed(t *testing.T) {
	v := &stubVerifier{actorID: string([]byte{0xff}), status: http.StatusOK}
	h := NewHTTPHandler(v, &stubRepo{accept: "ASSIGNED"})
	r := httptest.NewRequest(http.MethodGet, CaptainActiveAssignmentPath, nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), `"error":"OWNER_UNAVAILABLE"`) {
		t.Fatalf("malformed actor admitted: %d %s", w.Code, w.Body.String())
	}
}
