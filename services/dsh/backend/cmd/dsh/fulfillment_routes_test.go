package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type stubIdentitySessions struct {
	actor identityaccess.VerifiedActor
	err   error
}

func (s stubIdentitySessions) ResolveCurrentSession(_ context.Context, _ string) (identityaccess.VerifiedActor, error) {
	return s.actor, s.err
}

func (s stubIdentitySessions) ResolveBrowserOwnerGrant(_ context.Context, _, _ string) (identityaccess.VerifiedActor, error) {
	return s.actor, s.err
}

func (s stubIdentitySessions) RequireOperatorPermission(_ context.Context, _, _, _ string) error {
	return nil
}

func (s stubIdentitySessions) RequireOperatorPermissions(_ context.Context, _, _ string, _ []string) error {
	return nil
}

func TestRoleAccessVerifierEnforcesRoleAndCredentials(t *testing.T) {
	bearer := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))
	grant := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{5}, 68))

	t.Run("missing authorization returns 401", func(t *testing.T) {
		v := roleAccessVerifier{identity: stubIdentitySessions{actor: identityaccess.VerifiedActor{Subject: "cap-1", Role: identityaccess.CaptainRole}}}
		req := httptest.NewRequest(http.MethodGet, "/v1/captains/me/dispatch-offers", nil)
		_, status := v.VerifyCaptain(req.Context(), req, "listCurrentCaptainDispatchOffers")
		if status != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d", status)
		}
	})

	t.Run("customer bearer rejected with 403 on captain operation", func(t *testing.T) {
		v := roleAccessVerifier{identity: stubIdentitySessions{actor: identityaccess.VerifiedActor{Subject: "cust-1", Role: identityaccess.CustomerRole}}}
		req := httptest.NewRequest(http.MethodGet, "/v1/captains/me/dispatch-offers", nil)
		req.Header.Set("Authorization", "Bearer "+bearer)
		_, status := v.VerifyCaptain(req.Context(), req, "listCurrentCaptainDispatchOffers")
		if status != http.StatusForbidden {
			t.Fatalf("expected 403, got %d", status)
		}
	})

	t.Run("captain browser grant accepted on captain operation and rejected on merchant operation", func(t *testing.T) {
		v := roleAccessVerifier{identity: stubIdentitySessions{actor: identityaccess.VerifiedActor{Subject: "cap-1", Role: identityaccess.CaptainRole}}}
		req := httptest.NewRequest(http.MethodGet, "/v1/captains/me/dispatch-offers", nil)
		req.Header.Set("Authorization", "Bearer "+grant)
		actor, status := v.VerifyCaptain(req.Context(), req, "listCurrentCaptainDispatchOffers")
		if status != http.StatusOK || actor != "cap-1" {
			t.Fatalf("expected 200 cap-1, got %d %q", status, actor)
		}
		_, mStatus := v.VerifyMerchant(req.Context(), req, "confirmMerchantStoreOrderHandoff")
		if mStatus != http.StatusForbidden {
			t.Fatalf("expected 403 for captain on merchant operation, got %d", mStatus)
		}
	})

	t.Run("mounted routes enforce authentication before SQL", func(t *testing.T) {
		mux := http.NewServeMux()
		db := &sql.DB{}
		identity := stubIdentitySessions{err: identityaccess.ErrUnauthorized}
		if err := mountCaptainFulfillmentRoutes(mux, db, "dsh_test_mount", identity); err != nil {
			t.Fatalf("mountCaptainFulfillmentRoutes: %v", err)
		}
		if err := mountMerchantFulfillmentRoutes(mux, db, "dsh_test_mount", identity); err != nil {
			t.Fatalf("mountMerchantFulfillmentRoutes: %v", err)
		}
		for _, tc := range []struct {
			method, path, body string
		}{
			{http.MethodGet, "/v1/captains/me/dispatch-offers", ""},
			{http.MethodGet, "/v1/captains/me/store-invitations", ""},
			{http.MethodGet, "/v1/captains/me/store-memberships", ""},
			{http.MethodPost, "/v1/stores/store-1/orders/order-1/handoff-confirmations", `{"assignmentId":"assign-0001","operationId":"op-handoff-1","itemCount":1}`},
			{http.MethodPost, "/v1/stores/store-1/captain-invitations", `{"invitationId":"inv-00001","captainActorId":"cap-1","operationId":"op-inv-001","labelName":"Store A","expiresAt":"2026-12-09T01:00:00Z"}`},
		} {
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			if tc.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("%s %s: expected 401, got %d %s", tc.method, tc.path, rec.Code, rec.Body.String())
			}
		}
	})
}
