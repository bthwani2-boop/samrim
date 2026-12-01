package session

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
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

func TestIdentityBodylessRequestRepresentation(t *testing.T) {
	// These handlers have no body or query in their owner contracts. Use
	// unavailable owners so any accepted request is distinguishable from
	// rejection, without issuing, rotating or revoking actual credentials.
	routes := []struct {
		method, path string
		handler      http.Handler
		auth         bool
	}{
		{http.MethodGet, "/v1/sessions/current", NewHandler(nil), true},
		{http.MethodDelete, "/v1/sessions/current", NewHandler(nil), true},
		{http.MethodPost, "/v1/actors/me/merchant-role", NewHandler(nil), true},
		{http.MethodPost, "/v1/actors/me/merchant-session", NewHandler(nil), true},
		{http.MethodGet, "/v1/operators/me/permissions/operations", NewHandler(nil), true},
		{http.MethodPost, CaptainAdmitPath, NewCaptainHandler(nil), true},
		{http.MethodPost, CaptainReentryPath, NewCaptainHandler(nil), true},
		{http.MethodPost, PersistentStartPath, NewPersistentSessionHandler(nil), true},
		{http.MethodPost, PersistentRefreshPath, NewPersistentSessionHandler(nil), true},
		{http.MethodDelete, PersistentRefreshPath, NewPersistentSessionHandler(nil), true},
		{http.MethodPost, OperatorPasskeyOptionsPath, NewOperatorPasskeyHandler(nil), false},
	}
	for _, route := range routes {
		t.Run(route.method+" "+route.path, func(t *testing.T) {
			for _, tc := range []struct {
				name   string
				mutate func(*http.Request)
				want   int
			}{
				{"canonical", func(*http.Request) {}, 503},
				{"query", func(r *http.Request) { r.URL.RawQuery = "x=1" }, 400},
				{"empty query delimiter", func(r *http.Request) { r.URL.ForceQuery = true }, 400},
				{"fragment", func(r *http.Request) { r.URL.Fragment = "x" }, 400},
				{"body", func(r *http.Request) { r.ContentLength = 1 }, 400},
				{"unknown length", func(r *http.Request) { r.ContentLength = -1 }, 400},
				{"streaming", func(r *http.Request) { r.TransferEncoding = []string{"chunked"} }, 400},
				{"media", func(r *http.Request) { r.Header.Set("Content-Type", "application/json") }, 400},
				{"empty media", func(r *http.Request) { r.Header.Set("Content-Type", "") }, 400},
				{"first empty duplicate media", func(r *http.Request) {
					r.Header.Add("Content-Type", "")
					r.Header.Add("Content-Type", "application/json")
				}, 400},
				{"encoding", func(r *http.Request) { r.Header.Set("Content-Encoding", "identity") }, 400},
				{"declared trailer", func(r *http.Request) { r.Trailer = http.Header{"X-Role": nil} }, 400},
				{"trailer header", func(r *http.Request) { r.Header.Set("Trailer", "X-Role") }, 400},
			} {
				t.Run(tc.name, func(t *testing.T) {
					req := httptest.NewRequest(route.method, route.path, nil)
					if route.auth {
						req.Header.Set("Authorization", canonicalTestBearer(t))
					}
					tc.mutate(req)
					rec := httptest.NewRecorder()
					route.handler.ServeHTTP(rec, req)
					if rec.Code != tc.want || rec.Header().Get("Cache-Control") != "no-store" {
						t.Fatalf("status=%d want=%d", rec.Code, tc.want)
					}
				})
			}
		})
	}
}

func TestIdentityBodylessPermissionReviewRejectsBeforeOwner(t *testing.T) {
	for _, mutate := range []func(*http.Request){
		func(r *http.Request) { r.URL.ForceQuery = true },
		func(r *http.Request) { r.URL.Fragment = "x" },
		func(r *http.Request) { r.Header.Set("Content-Type", "application/json") },
		func(r *http.Request) { r.Header.Set("Content-Encoding", "identity") },
	} {
		req := httptest.NewRequest(http.MethodGet, "/v1/operators/synthetic-operator-b/permissions", nil)
		// Missing credentials must not hide a malformed representation.
		mutate(req)
		rec := httptest.NewRecorder()
		NewOperatorPermissionReviewHandler(nil, false).ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("status=%d want=400", rec.Code)
		}
	}
}

type identityFailingBody struct{}

func (identityFailingBody) Read([]byte) (int, error) { return 0, errors.New("interrupted body") }
func (identityFailingBody) Close() error             { return nil }

type identityLateTrailerBody struct{ request *http.Request }

func (b identityLateTrailerBody) Read([]byte) (int, error) {
	b.request.Trailer = http.Header{"X-Role": []string{"operator"}}
	return 0, io.EOF
}
func (identityLateTrailerBody) Close() error { return nil }

func TestIdentityBodylessRequestRequiresEOFBeforeOwner(t *testing.T) {
	token, digest := testToken(110)
	for _, tc := range []struct {
		name   string
		mutate func(*http.Request)
	}{
		{"unexpected data after length zero", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader("x")) }},
		{"interrupted body", func(r *http.Request) { r.Body = identityFailingBody{} }},
		{"late trailer", func(r *http.Request) { r.Body = identityLateTrailerBody{r} }},
		{"cancelled", func(r *http.Request) {
			ctx, cancel := context.WithCancel(r.Context())
			cancel()
			*r = *r.WithContext(ctx)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			owner := &persistentHTTPFixture{t: t, digest: digest, operation: "end"}
			req := httptest.NewRequest(http.MethodDelete, PersistentRefreshPath, nil)
			req.Header.Set("Authorization", "Bearer "+token)
			tc.mutate(req)
			rec := httptest.NewRecorder()
			NewPersistentSessionHandler(owner).ServeHTTP(rec, req)
			if rec.Code != 400 || owner.calls != 0 {
				t.Fatalf("status=%d calls=%d", rec.Code, owner.calls)
			}
		})
	}
}

func TestIdentityBodylessNativeHTTPAdmission(t *testing.T) {
	for _, useHTTP2 := range []bool{false, true} {
		name := "HTTP1"
		if useHTTP2 {
			name = "HTTP2"
		}
		t.Run(name, func(t *testing.T) {
			var reads atomic.Int32
			token, _ := testToken(8)
			handler := NewHandler(NewVerifier(readerFunc(func(context.Context, [32]byte) (Principal, error) {
				reads.Add(1)
				return Principal{ActorID: "synthetic-a", Role: "customer", ExpiresAt: time.Now().UTC().Add(time.Hour)}, nil
			})))
			server := httptest.NewUnstartedServer(handler)
			server.EnableHTTP2 = useHTTP2
			server.StartTLS()
			defer server.Close()
			client := server.Client()
			client.Timeout = 3 * time.Second
			for _, tc := range []struct {
				suffix, media string
				want          int
			}{
				{"", "", 200}, {"?", "", 400}, {"?x=1", "", 400}, {"", "application/json", 400},
			} {
				req, err := http.NewRequest(http.MethodGet, server.URL+"/v1/sessions/current"+tc.suffix, nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Authorization", "Bearer "+token)
				if tc.media != "" {
					req.Header.Set("Content-Type", tc.media)
				}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatal(err)
				}
				_, readErr := io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
				if readErr != nil || resp.StatusCode != tc.want || (resp.ProtoMajor == 2) != useHTTP2 {
					t.Fatalf("status=%d want=%d protocol=%s read=%v", resp.StatusCode, tc.want, resp.Proto, readErr)
				}
			}
			if reads.Load() != 1 {
				t.Fatalf("owner reads=%d want=1", reads.Load())
			}
		})
	}
}
