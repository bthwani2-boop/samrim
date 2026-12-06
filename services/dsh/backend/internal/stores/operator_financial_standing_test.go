package stores

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type financialStandingAdmissionIdentity struct {
	t                         *testing.T
	role                      identityaccess.ActorRole
	sessionErr, permissionErr error
	sessions, permissions     int
}

func (i *financialStandingAdmissionIdentity) ResolveCurrentSession(_ context.Context, token string) (identityaccess.VerifiedActor, error) {
	i.sessions++
	if token != testfixture.Bearer("synthetic") {
		i.t.Fatalf("unexpected credential passed to Identity")
	}
	if i.sessionErr != nil {
		return identityaccess.VerifiedActor{}, i.sessionErr
	}
	return identityaccess.VerifiedActor{Subject: "operator-a", Role: i.role}, nil
}

func (i *financialStandingAdmissionIdentity) RequireOperatorPermission(_ context.Context, token, actor, permission string) error {
	i.permissions++
	if token != testfixture.Bearer("synthetic") || actor != "operator-a" || permission != "finance" {
		i.t.Fatalf("incorrect Finance authorization boundary: actor=%q permission=%q", actor, permission)
	}
	return i.permissionErr
}

func TestOperatorFinancialStandingAdmission(t *testing.T) {
	const path = "/v1/operators/stores/store-a/financial-standing"
	for _, tc := range []struct {
		name, method, target, body, auth string
		role                             identityaccess.ActorRole
		sessionErr, permissionErr        error
		chunked, duplicateAuth           bool
		status, sessions, permissions    int
		code                             string
	}{
		{name: "anonymous", method: "GET", target: path, status: 401, code: "UNAUTHENTICATED"},
		{name: "duplicate authorization", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), duplicateAuth: true, status: 401, code: "UNAUTHENTICATED"},
		{name: "malformed authorization", method: "GET", target: path, auth: "Bearer synthetic other", status: 401, code: "UNAUTHENTICATED"},
		{name: "revoked session", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), sessionErr: identityaccess.ErrUnauthorized, status: 401, sessions: 1, code: "UNAUTHENTICATED"},
		{name: "identity unavailable", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), sessionErr: identityaccess.ErrIdentityUnavailable, status: 503, sessions: 1, code: "IDENTITY_OWNER_UNAVAILABLE"},
		{name: "merchant", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.MerchantRole, status: 403, sessions: 1, code: "STORE_OPERATION_FORBIDDEN"},
		{name: "other permission", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, permissionErr: identityaccess.ErrForbidden, status: 403, sessions: 1, permissions: 1, code: "STORE_OPERATION_FORBIDDEN"},
		{name: "permission owner unavailable", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, permissionErr: identityaccess.ErrIdentityUnavailable, status: 503, sessions: 1, permissions: 1, code: "IDENTITY_OWNER_UNAVAILABLE"},
		{name: "query injection", method: "GET", target: path + "?actorId=other", auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400, code: "INVALID_OPERATIONAL_CHANGE"},
		{name: "empty query", method: "GET", target: path + "?", auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400, code: "INVALID_OPERATIONAL_CHANGE"},
		{name: "body", method: "GET", target: path, body: "{}", auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400, code: "INVALID_OPERATIONAL_CHANGE"},
		{name: "chunked body", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), chunked: true, status: 400, code: "INVALID_OPERATIONAL_CHANGE"},
		{name: "invalid Store", method: "GET", target: strings.Replace(path, "store-a", "STORE", 1), auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400, code: "INVALID_OPERATIONAL_CHANGE"},
		{name: "HEAD", method: "HEAD", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), status: 405},
		{name: "write", method: "POST", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), status: 405},
		{name: "authorized but missing database", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 503, sessions: 1, permissions: 1, code: "STORE_OWNER_UNAVAILABLE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &financialStandingAdmissionIdentity{t: t, role: tc.role, sessionErr: tc.sessionErr, permissionErr: tc.permissionErr}
			mux := http.NewServeMux()
			mux.Handle("/v1/operators/stores/{storeID}/financial-standing", NewOperatorFinancialStandingHandler(identity, nil))
			req := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
			if tc.auth != "" {
				req.Header.Set("Authorization", tc.auth)
			}
			if tc.duplicateAuth {
				req.Header.Add("Authorization", tc.auth)
			}
			if tc.chunked {
				req.TransferEncoding = []string{"chunked"}
				req.ContentLength = -1
			}
			req.Header.Set("X-Actor-ID", "untrusted-actor")
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, req)
			if w.Code != tc.status || identity.sessions != tc.sessions || identity.permissions != tc.permissions || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d sessions=%d permissions=%d response=%s", w.Code, identity.sessions, identity.permissions, w.Body.String())
			}
			if tc.status == 405 {
				if w.Header().Get("Allow") != "GET" || w.Body.Len() != 0 {
					t.Fatal("method rejection is not read-only")
				}
				return
			}
			var errorBody map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &errorBody); err != nil || len(errorBody) != 1 || errorBody["code"] != tc.code {
				t.Fatalf("unexpected rejection representation: %s (%v)", w.Body.String(), err)
			}
		})
	}
}
