package policies

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestStoreRegistrationPolicyHistoryParamsRejectUnsafeSelectors(t *testing.T) {
	for _, tc := range []struct {
		query  string
		limit  int
		before int64
		ok     bool
	}{
		{"", 20, 0, true},
		{"limit=10&beforeVersion=23", 10, 23, true},
		{"beforeVersion=2", 20, 2, true},
		{"limit=50", 50, 0, true},
		{"limit=0", 0, 0, false},
		{"limit=51", 0, 0, false},
		{"limit=-1", 0, 0, false},
		{"limit=01", 0, 0, false},
		{"beforeVersion=0", 0, 0, false},
		{"beforeVersion=0003", 0, 0, false},
		{"beforeVersion=9223372036854775808", 0, 0, false},
		{"limit=1&limit=2", 0, 0, false},
		{"actorId=other", 0, 0, false},
		{"limit=1&role=owner", 0, 0, false},
		{"beforeVersion=%ZZ", 0, 0, false},
		{"limit=+2", 0, 0, false},
		{"&", 0, 0, false},
		{"limit=2&", 0, 0, false},
		{"&limit=2", 0, 0, false},
		{"limit=2&&beforeVersion=3", 0, 0, false},
		{"beforeVersion=3&", 0, 0, false},
		{"beforeVersion=3&limit=2", 2, 3, true},
		{"limit=%32&beforeVersion=3", 2, 3, true},
	} {
		t.Run(strings.ReplaceAll(tc.query, "=", "_"), func(t *testing.T) {
			limit, before, ok := jsonwire.VersionHistoryParams(tc.query)
			if ok != tc.ok || (ok && (limit != tc.limit || before != tc.before)) {
				t.Fatalf("params(%q) => %d %d %v; expected %d %d %v",
					tc.query, limit, before, ok, tc.limit, tc.before, tc.ok)
			}
		})
	}
}

func TestStoreRegistrationPolicyHistoryReadEnforcesOperatorScope(t *testing.T) {
	path := "/v1/operators/cities/sanaa/store-registration-policy/DIRECT/history"
	for _, tc := range []struct {
		name     string
		identity identityaccess.Sessions
		path     string
		bearer   bool
		status   int
	}{
		{"missing token", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, path, false, 401},
		{"customer", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "customer-a", Role: "customer"}}, path, true, 403},
		{"merchant", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, path, true, 403},
		{"missing policy right", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}, permissionDenied: true}, path, true, 403},
		{"identity down", unavailableIdentitySessionAdapter{}, path, true, 503},
		{"cross-city", policyTestIdentity{}, "/v1/operators/cities/INVALID/store-registration-policy/DIRECT/history", true, 400},
		{"invalid relation", policyTestIdentity{}, "/v1/operators/cities/sanaa/store-registration-policy/OTHER/history", true, 400},
		{"malformed cursor", policyTestIdentity{}, path + "?limit=2&beforeVersion=0", true, 400},
		{"unauthorized extra query", policyTestIdentity{}, path + "?limit=2&actorId=other", true, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handler, err := MountStoreRegistrationPolicyRoutes(http.NewServeMux(), tc.identity, &PostgresPolicySource{})
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodGet, tc.path, nil)
			if tc.bearer {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.status {
				t.Fatalf("status %d expected %d: %s", rec.Code, tc.status, rec.Body.String())
			}
			if rec.Header().Get("Cache-Control") != "no-store" && rec.Code != http.StatusMethodNotAllowed {
				t.Fatal("audit response must never be cacheable")
			}
		})
	}
}

func TestStoreRegistrationPolicyHistoryRejectsReadContent(t *testing.T) {
	const path = "/v1/operators/cities/sanaa/store-registration-policy/DIRECT/history"
	for _, tc := range []struct {
		name, target, body string
		chunked            bool
	}{
		{"bare query", path + "?", "", false},
		{"empty selector", path + "?limit=2&", "", false},
		{"content", path, "{}", false},
		{"transfer encoding", path, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			handler, err := MountStoreRegistrationPolicyRoutes(http.NewServeMux(), policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, &PostgresPolicySource{})
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodGet, tc.target, strings.NewReader(tc.body))
			if tc.chunked {
				req.TransferEncoding = []string{"chunked"}
				req.ContentLength = -1
			}
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("invalid history request status=%d: %s", rec.Code, rec.Body.String())
			}
		})
	}
}
