package storecaptain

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
	inviteState  string
	inviteErr    error
	invitations  []OpenInvitation
	acceptState  string
	acceptErr    error
	declineState string
	memberships  []Membership
	changeState  string
	changeErr    error
}

func (r *stubRepo) Invite(_ context.Context, _, _, _, _, _, _ string, _ time.Time) (string, error) {
	return r.inviteState, r.inviteErr
}
func (r *stubRepo) ListOpenInvitationsForCaptain(_ context.Context, _ string) ([]OpenInvitation, error) {
	return r.invitations, nil
}
func (r *stubRepo) AcceptInvitation(_ context.Context, _, _, _ string) (string, error) {
	return r.acceptState, r.acceptErr
}
func (r *stubRepo) DeclineInvitation(_ context.Context, _, _, _ string) (string, error) {
	return r.declineState, nil
}
func (r *stubRepo) ListActiveMembershipsForCaptain(_ context.Context, _ string) ([]Membership, error) {
	return r.memberships, nil
}
func (r *stubRepo) ChangeMembership(_ context.Context, _, _ string, _ int64, _, _, _, _ string) (string, error) {
	return r.changeState, r.changeErr
}

func TestStoreCaptainHTTPHandler(t *testing.T) {
	now := time.Date(2026, 12, 8, 1, 0, 0, 0, time.UTC)
	verifier := &stubVerifier{
		merchantActor:  "merchant-1",
		merchantStatus: http.StatusOK,
		captainActor:   "captain-1",
		captainStatus:  http.StatusOK,
	}
	repo := &stubRepo{
		inviteState:  "INVITED",
		acceptState:  "ACCEPTED",
		declineState: "DECLINED",
		changeState:  "SUSPENDED",
		invitations: []OpenInvitation{{
			InvitationID:     "inv-00001",
			StoreID:          "store-1",
			InvitedByActorID: "merchant-1",
			LabelName:        "Store Alpha",
			InvitedAt:        now,
			ExpiresAt:        now.Add(24 * time.Hour),
		}},
		memberships: []Membership{{
			StoreID:            "store-1",
			CaptainActorID:     "captain-1",
			Status:             "ACTIVE",
			Version:            1,
			SourceInvitationID: "inv-00001",
			UpdatedAt:          now,
		}},
	}
	h := NewHTTPHandler(verifier, repo)

	t.Run("merchant invites captain", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v1/stores/store-1/captain-invitations",
			strings.NewReader(`{"invitationId":"inv-00001","captainActorId":"captain-1","operationId":"op-inv-001","labelName":"Store Alpha","expiresAt":"2026-12-09T01:00:00Z"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"state":"INVITED"`) {
			t.Fatalf("expected 200 INVITED, got %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("captain lists open invitations", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/v1/captains/me/store-invitations", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"invitationId":"inv-00001"`) {
			t.Fatalf("expected 200 invitation list, got %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("captain accepts invitation", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/v1/captains/me/store-invitations/inv-00001/accept",
			strings.NewReader(`{"operationId":"op-acc-001"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"state":"ACCEPTED"`) {
			t.Fatalf("expected 200 ACCEPTED, got %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("captain lists active memberships and leaves", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/v1/captains/me/store-memberships", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"sourceInvitationId":"inv-00001"`) {
			t.Fatalf("expected 200 membership list, got %d %s", rec.Code, rec.Body.String())
		}
		repo.changeState = "LEFT"
		leaveReq := httptest.NewRequest(http.MethodPost, "/v1/captains/me/store-memberships/store-1/leave",
			strings.NewReader(`{"expectedVersion":1,"operationId":"op-leave-1","reason":"relocating"}`))
		leaveReq.Header.Set("Content-Type", "application/json")
		leaveRec := httptest.NewRecorder()
		h.ServeHTTP(leaveRec, leaveReq)
		if leaveRec.Code != http.StatusOK || !strings.Contains(leaveRec.Body.String(), `"state":"LEFT"`) {
			t.Fatalf("expected 200 LEFT, got %d %s", leaveRec.Code, leaveRec.Body.String())
		}
	})

	t.Run("merchant suspends captain and conflict maps to 409", func(t *testing.T) {
		repo.changeState = "SUSPENDED"
		req := httptest.NewRequest(http.MethodPatch, "/v1/stores/store-1/captain-memberships/captain-1",
			strings.NewReader(`{"expectedVersion":1,"newStatus":"SUSPENDED","operationId":"op-susp-01","reason":"shift pause"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"state":"SUSPENDED"`) {
			t.Fatalf("expected 200 SUSPENDED, got %d %s", rec.Code, rec.Body.String())
		}

		repo.changeErr = &pq.Error{Code: "23514"}
		defer func() { repo.changeErr = nil }()
		rec2 := httptest.NewRecorder()
		req2 := httptest.NewRequest(http.MethodPatch, "/v1/stores/store-1/captain-memberships/captain-1",
			strings.NewReader(`{"expectedVersion":1,"newStatus":"REMOVED","operationId":"op-rem-001","reason":"stale version"}`))
		req2.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(rec2, req2)
		if rec2.Code != http.StatusConflict || !strings.Contains(rec2.Body.String(), `"MEMBERSHIP_CONFLICT"`) {
			t.Fatalf("expected 409 MEMBERSHIP_CONFLICT, got %d %s", rec2.Code, rec2.Body.String())
		}
	})
}

func TestInvalidIdentityRepresentationFailsClosed(t *testing.T) {
	v := &stubVerifier{captainActor: string([]byte{0xff}), captainStatus: http.StatusOK}
	h := NewHTTPHandler(v, &stubRepo{})
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/captains/me/store-memberships", nil))
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), `"error":"OWNER_UNAVAILABLE"`) {
		t.Fatalf("malformed actor admitted: %d %s", w.Code, w.Body.String())
	}
}
