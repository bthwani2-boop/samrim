package session

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type observedJSONRequestBody struct {
	io.Reader
	reads int
}

func (b *observedJSONRequestBody) Read(p []byte) (int, error) {
	b.reads++
	return b.Reader.Read(p)
}
func (*observedJSONRequestBody) Close() error { return nil }

func TestIdentityJSONRequestMediaRejectedBeforeReadOrOwner(t *testing.T) {
	for _, tc := range []struct {
		name     string
		headers  []string
		encoding string
	}{
		{"missing", nil, ""},
		{"wrong media", []string{"text/plain"}, ""},
		{"malformed parameter", []string{"application/json; charset"}, ""},
		{"duplicate conflicting fields", []string{"application/json", "text/plain"}, ""},
		{"duplicate identical fields", []string{"application/json", "application/json"}, ""},
		{"combined fields", []string{"application/json, application/json"}, ""},
		{"foreign charset", []string{"application/json; charset=iso-8859-1"}, ""},
		{"unknown parameter", []string{"application/json; profile=other"}, ""},
		{"duplicate charset", []string{"application/json; charset=utf-8; charset=utf-8"}, ""},
		{"extended charset", []string{"application/json; charset*=utf-8''utf-8"}, ""},
		{"trailing separator", []string{"application/json;"}, ""},
		{"non HTTP whitespace", []string{"\u00a0application/json"}, ""},
		{"Unicode whitespace after equals", []string{"application/json; charset=\u00a0utf-8"}, ""},
		{"Unicode whitespace at end", []string{"application/json; charset=utf-8\u00a0"}, ""},
		{"encoded body", []string{"application/json"}, "gzip"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			spy := &operatorPermissionManagerSpy{}
			for _, route := range []struct {
				path, method string
				handler      http.Handler
			}{
				{PhoneChallengePath, http.MethodPost, &customerPhoneHandler{}},
				{PhoneVerifyPath, http.MethodPost, &customerPhoneHandler{}},
				{OperatorPasskeyFinishPath, http.MethodPost, NewOperatorPasskeyHandler(nil)},
				{OperatorInitialRegistrationOptionsPath, http.MethodPost, NewOperatorInitialRegistrationHandler(nil)},
				{OperatorInitialRegistrationFinishPath, http.MethodPost, NewOperatorInitialRegistrationHandler(nil)},
				{OperatorPasskeyRecoveryOptionsPath, http.MethodPost, NewOperatorPasskeyRecoveryHandler(nil)},
				{OperatorPasskeyRecoveryFinishPath, http.MethodPost, NewOperatorPasskeyRecoveryHandler(nil)},
				{"/v1/operators/synthetic-operator-b/permissions/operations", http.MethodPatch, NewOperatorPermissionManagementHandler(spy)},
			} {
				t.Run(route.path, func(t *testing.T) {
					body := &observedJSONRequestBody{Reader: strings.NewReader("{}")}
					req := httptest.NewRequest(route.method, route.path, body)
					req.ContentLength = 2
					for _, v := range tc.headers {
						req.Header.Add("Content-Type", v)
					}
					if tc.encoding != "" {
						req.Header.Set("Content-Encoding", tc.encoding)
					}
					if route.method == http.MethodPatch {
						req.Header.Set("Authorization", canonicalTestBearer(t))
					}
					rec := httptest.NewRecorder()
					route.handler.ServeHTTP(rec, req)
					if rec.Code != http.StatusBadRequest || body.reads != 0 || spy.called != 0 || rec.Header().Get("Cache-Control") != "no-store" {
						t.Fatalf("status=%d body reads=%d owner calls=%d", rec.Code, body.reads, spy.called)
					}
				})
			}
		})
	}
}

func TestIdentityJSONRequestMediaAcceptsCanonicalUTF8(t *testing.T) {
	for _, media := range []string{"application/json", "Application/JSON; charset=UTF-8", "application/json; charset=\"utf-8\""} {
		spy := &operatorPermissionManagerSpy{}
		req := operatorAdminTestRequest(t, "/v1/operators/synthetic-operator-b/permissions/operations", validOperatorAdminBody())
		req.Header.Set("Content-Type", media)
		rec := httptest.NewRecorder()
		NewOperatorPermissionManagementHandler(spy).ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || spy.called != 1 {
			t.Fatalf("media=%q status=%d owner calls=%d", media, rec.Code, spy.called)
		}
	}
}
