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

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/dispatch"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/fulfillment"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storecaptain"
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

type fulfillmentGrantRecorder struct {
	operations  []string
	nativeCalls int
}

func (s *fulfillmentGrantRecorder) ResolveCurrentSession(_ context.Context, _ string) (identityaccess.VerifiedActor, error) {
	s.nativeCalls++
	return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
}
func (s *fulfillmentGrantRecorder) ResolveBrowserOwnerGrant(_ context.Context, _, operation string) (identityaccess.VerifiedActor, error) {
	s.operations = append(s.operations, operation)
	return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
}

// Exercise the actual serving mux and private browser admission, not just the domain handlers.
func TestFulfillmentBrowserRouteAdmission(t *testing.T) {
	const captainOrigin = "http://captain.bthwani.localhost:8083"
	const merchantOrigin = "http://merchant.bthwani.localhost:8082"
	const digest = "1111111111111111111111111111111111111111111111111111111111111111"
	mux := http.NewServeMux()
	identity := &fulfillmentGrantRecorder{}
	db := &sql.DB{}
	if err := mountCaptainFulfillmentRoutes(mux, db, "dsh_test_mount", identity); err != nil {
		t.Fatal(err)
	}
	if err := mountMerchantFulfillmentRoutes(mux, db, "dsh_test_mount", identity); err != nil {
		t.Fatal(err)
	}
	handler := browseraccess.PrivateMux(mux, map[string]bool{captainOrigin: true, merchantOrigin: true}, http.NotFoundHandler(), "/v1/captains/me/", "/v1/stores/")
	grant := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{5}, 68))
	native := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{3}, 32))
	routes := []struct{ method, path, origin, operation, body string }{
		{"GET", "/v1/captains/me/active-assignment", captainOrigin, "getCurrentCaptainActiveAssignment", ""},
		{"GET", "/v1/captains/me/dispatch-offers", captainOrigin, "listCurrentCaptainDispatchOffers", ""},
		{"POST", "/v1/captains/me/dispatch-offers/offer-test/accept", captainOrigin, "acceptCurrentCaptainDispatchOffer", `{"assignmentId":"assign-test","operationId":"operation-test"}`},
		{"POST", "/v1/captains/me/dispatch-offers/offer-test/decline", captainOrigin, "declineCurrentCaptainDispatchOffer", `{"operationId":"operation-test"}`},
		{"POST", "/v1/captains/me/assignments/assign-test/pickup", captainOrigin, "completeCurrentCaptainOrderPickup", `{"operationId":"operation-test","proofDigest":"` + digest + `"}`},
		{"POST", "/v1/captains/me/assignments/assign-test/delivery-outcome", captainOrigin, "recordCurrentCaptainDeliveryOutcome", `{"operationId":"operation-test","proofDigest":"` + digest + `","outcome":"DELIVERED","notes":"Delivered"}`},
		{"GET", "/v1/captains/me/store-invitations", captainOrigin, "listCurrentCaptainStoreInvitations", ""},
		{"POST", "/v1/captains/me/store-invitations/invite-test/accept", captainOrigin, "acceptCurrentCaptainStoreInvitation", `{"operationId":"operation-test"}`},
		{"POST", "/v1/captains/me/store-invitations/invite-test/decline", captainOrigin, "declineCurrentCaptainStoreInvitation", `{"operationId":"operation-test"}`},
		{"GET", "/v1/captains/me/store-memberships", captainOrigin, "listCurrentCaptainStoreMemberships", ""},
		{"POST", "/v1/captains/me/store-memberships/store-test/leave", captainOrigin, "leaveCurrentCaptainStoreMembership", `{"expectedVersion":1,"operationId":"operation-test","reason":"Leaving"}`},
		{"POST", "/v1/stores/store-test/orders/order-test/handoff-confirmations", merchantOrigin, "confirmMerchantStoreOrderHandoff", `{"assignmentId":"assign-test","operationId":"operation-test","itemCount":1}`},
		{"POST", "/v1/stores/store-test/orders/order-test/customer-pickup", merchantOrigin, "completeMerchantStoreCustomerPickup", `{"customerActorId":"customer-test","operationId":"operation-test","proofDigest":"` + digest + `"}`},
		{"POST", "/v1/stores/store-test/captain-invitations", merchantOrigin, "inviteMerchantStoreCaptain", `{"invitationId":"invite-test","captainActorId":"captain-test","operationId":"operation-test","labelName":"Store Test","expiresAt":"2026-12-09T01:00:00Z"}`},
		{"PATCH", "/v1/stores/store-test/captain-memberships/captain-test", merchantOrigin, "changeMerchantStoreCaptainMembership", `{"expectedVersion":1,"newStatus":"SUSPENDED","operationId":"operation-test","reason":"Suspended"}`},
	}
	for _, route := range routes {
		t.Run(route.operation, func(t *testing.T) {
			send := func(method, path, origin, requested, auth, body string) *httptest.ResponseRecorder {
				req := httptest.NewRequest(method, path, strings.NewReader(body))
				if origin != "" {
					req.Header.Set("Origin", origin)
				}
				if requested != "" {
					req.Header.Set("Access-Control-Request-Method", requested)
					req.Header.Set("Access-Control-Request-Headers", "authorization")
					if requested != "GET" {
						req.Header.Set("Access-Control-Request-Headers", "authorization, content-type")
					}
				}
				if auth != "" {
					req.Header.Set("Authorization", auth)
				}
				if body != "" {
					req.Header.Set("Content-Type", "application/json")
				}
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				return rec
			}
			before := len(identity.operations)
			preflight := send("OPTIONS", route.path, route.origin, route.method, "", "")
			if preflight.Code != 204 || preflight.Header().Get("Access-Control-Allow-Origin") != route.origin || preflight.Header().Get("Access-Control-Allow-Methods") != route.method {
				t.Errorf("preflight status=%d headers=%v", preflight.Code, preflight.Header())
			}
			wrong := "GET"
			if route.method == "GET" {
				wrong = "POST"
			}
			for _, denied := range []struct{ path, origin, requested string }{
				{route.path, route.origin, wrong},
				{route.path, route.origin, "HEAD"},
				{route.path, "https://foreign.invalid", route.method},
				{strings.Replace(route.path, "/v1/", "/%761/", 1), route.origin, route.method},
				{route.path + "/unexpected", route.origin, route.method},
			} {
				rec := send("OPTIONS", denied.path, denied.origin, denied.requested, "", "")
				if rec.Code != 403 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
					t.Errorf("denied %s %s %s status=%d", denied.requested, denied.path, denied.origin, rec.Code)
				}
			}
			if len(identity.operations) != before || identity.nativeCalls != 0 {
				t.Fatal("preflight called Identity")
			}
			// A canonical browser grant reaches the exact operation but cannot acquire authority.
			rec := send(route.method, route.path, route.origin, "", grant, route.body)
			if rec.Code != 401 || rec.Header().Get("Access-Control-Allow-Origin") != route.origin || len(identity.operations) != before+1 || identity.operations[len(identity.operations)-1] != route.operation {
				t.Errorf("browser grant status=%d operations=%v headers=%v", rec.Code, identity.operations, rec.Header())
			}
			// Native bearer must never become browser authority.
			count := len(identity.operations)
			rec = send(route.method, route.path, route.origin, "", native, route.body)
			if rec.Code != 403 || len(identity.operations) != count || identity.nativeCalls != 0 {
				t.Errorf("native bearer via browser status=%d", rec.Code)
			}
		})
	}
}

// Every fulfillment repository consumes the same DSH namespace contract;
// valid SQL identifier syntax alone does not admit a foreign owner.
func TestFulfillmentStoreNamespaceAdmission(t *testing.T) {
	db := &sql.DB{}
	constructors := map[string]func(string) error{
		"dispatch":     func(schema string) error { _, err := dispatch.NewStore(db, schema); return err },
		"fulfillment":  func(schema string) error { _, err := fulfillment.NewStore(db, schema); return err },
		"storecaptain": func(schema string) error { _, err := storecaptain.NewStore(db, schema); return err },
	}
	for name, construct := range constructors {
		t.Run(name, func(t *testing.T) {
			for _, schema := range []string{"dsh", "dsh_test_mount", "dsh_test_" + strings.Repeat("x", 54)} {
				if err := construct(schema); err != nil {
					t.Errorf("canonical DSH schema %q refused: %v", schema, err)
				}
			}
			for _, schema := range []string{"public", "identity", "wlt", "pg_catalog", "pg_temp", "identity_test_x", "dsh_test_", "dsh_test_" + strings.Repeat("x", 55), "dsh_test_A", "dsh_test_a.b", "dsh_test_a;", ""} {
				if err := construct(schema); err == nil {
					t.Errorf("foreign or invalid namespace %q admitted", schema)
				}
			}
		})
	}
}
