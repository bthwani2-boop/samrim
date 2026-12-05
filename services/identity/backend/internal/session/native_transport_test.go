package session

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestIdentityNativeTransportRejectsBrowserMetadata(t *testing.T) {
	routes := []struct {
		method, target string
		handler        http.Handler
	}{
		{"GET", "/v1/sessions/current", NewHandler(nil)},
		{"DELETE", "/v1/sessions/current", NewHandler(nil)},
		{"POST", PersistentStartPath, NewPersistentSessionHandler(nil)},
		{"POST", PersistentRefreshPath, NewPersistentSessionHandler(nil)},
		{"DELETE", PersistentRefreshPath, NewPersistentSessionHandler(nil)},
		{"POST", "/v1/actors/me/merchant-role", NewHandler(nil)},
		{"POST", "/v1/actors/me/merchant-session", NewHandler(nil)},
		{"POST", CaptainAdmitPath, NewCaptainHandler(nil)},
		{"POST", CaptainReentryPath, NewCaptainHandler(nil)},
		{"GET", "/v1/operators/me/permissions/operations", NewHandler(nil)},
		{"GET", "/v1/operators/synthetic-operator/permissions", NewOperatorPermissionReviewHandler(nil, false)},
		{"PATCH", "/v1/operators/synthetic-operator/permissions/operations", NewOperatorPermissionManagementHandler(nil)},
		{"POST", OperatorPasskeyOptionsPath, NewOperatorPasskeyHandler(nil)},
		{"POST", OperatorPasskeyFinishPath, NewOperatorPasskeyHandler(nil)},
		{"POST", OperatorInitialRegistrationOptionsPath, NewOperatorInitialRegistrationHandler(nil)},
		{"POST", OperatorInitialRegistrationFinishPath, NewOperatorInitialRegistrationHandler(nil)},
		{"POST", OperatorPasskeyRecoveryOptionsPath, NewOperatorPasskeyRecoveryHandler(nil)},
		{"POST", OperatorPasskeyRecoveryFinishPath, NewOperatorPasskeyRecoveryHandler(nil)},
	}
	for _, route := range routes {
		t.Run(route.method+route.target, func(t *testing.T) {
			for _, field := range []struct{ name, value string }{
				{"Origin", "http://localhost:8081"}, {"Origin", "null"}, {"Origin", ""},
				{"Cookie", "synthetic=value"}, {"Sec-Fetch-Site", "same-origin"},
				{"Sec-Fetch-Site", "cross-site"}, {"Sec-Fetch-Dest", "empty"},
				{"Sec-Fetch-User", "?1"}, {"Access-Control-Request-Method", "POST"},
				{"Access-Control-Request-Headers", "authorization"},
				{"Access-Control-Request-Private-Network", "true"},
			} {
				req := httptest.NewRequest(route.method, route.target, nil)
				req.Header.Set(field.name, field.value)
				rec := httptest.NewRecorder()
				route.handler.ServeHTTP(rec, req)
				if rec.Code != 403 || rec.Header().Get("Access-Control-Allow-Origin") != "" ||
					rec.Header().Get("Cache-Control") != "no-store" {
					t.Errorf("%s=%q: status=%d", field.name, field.value, rec.Code)
				}
			}
		})
	}
}

func TestIdentityPersistentNativeTransportKeepsServerFetch(t *testing.T) {
	token, digest := testToken(110)
	owner := &persistentHTTPFixture{t: t, digest: digest, operation: "start"}
	handler := NewPersistentSessionHandler(owner)
	req := httptest.NewRequest(http.MethodPost, PersistentStartPath, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Sec-Fetch-Mode", "cors")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != 201 || owner.calls != 1 {
		t.Fatalf("native server fetch lost: %d, calls=%d", rec.Code, owner.calls)
	}
	req = httptest.NewRequest(http.MethodPost, PersistentStartPath, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Origin", "http://localhost:8081")
	rec = httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != 403 || owner.calls != 1 {
		t.Fatalf("browser request reached native owner: %d, calls=%d", rec.Code, owner.calls)
	}
}
