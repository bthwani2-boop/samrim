package session

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

type persistentHTTPFixture struct {
	t         *testing.T
	digest    [32]byte
	operation string
	calls     int
	err       error
	grant     PersistentGrant
	rotation  PersistentRotation
	expected  *SessionContext
}

func (f *persistentHTTPFixture) check(operation string, digest [32]byte) {
	f.t.Helper()
	f.calls++
	if operation != f.operation || digest != f.digest {
		f.t.Fatalf("unexpected owner operation %q or credential digest", operation)
	}
}
func (f *persistentHTTPFixture) StartPersistent(_ context.Context, digest [32]byte) (PersistentGrant, error) {
	f.check("start", digest)
	return f.grant, f.err
}
func (f *persistentHTTPFixture) RotatePersistent(_ context.Context, digest [32]byte, expected *SessionContext) (PersistentRotation, error) {
	f.check("rotate", digest)
	if !reflect.DeepEqual(expected, f.expected) {
		f.t.Fatalf("unexpected session context: %+v", expected)
	}
	return f.rotation, f.err
}
func (f *persistentHTTPFixture) EndPersistent(_ context.Context, digest [32]byte, expected *SessionContext) error {
	f.check("end", digest)
	if !reflect.DeepEqual(expected, f.expected) {
		f.t.Fatalf("unexpected session context: %+v", expected)
	}
	return f.err
}

func TestPersistentHTTPAdmissionAndOwnerDecisions(t *testing.T) {
	token, digest := testToken(110)
	access, _ := testToken(111)
	refresh, _ := testToken(112)
	now := time.Now().UTC().Truncate(time.Second)
	const family = "01234567-89ab-4def-8123-456789abcdef"
	grant := PersistentGrant{FamilyID: family, RefreshToken: refresh, RefreshExpiresAt: now.Add(time.Hour)}
	rotation := PersistentRotation{FamilyID: family, AccessToken: access, SessionExpiresAt: now.Add(time.Minute), RefreshToken: refresh, RefreshExpiresAt: now.Add(time.Hour)}
	for _, tc := range []struct {
		name, method, path, operation string
		mutate                        func(*http.Request)
		ownerErr                      error
		noOwner                       bool
		status                        int
		code                          string
	}{
		{"start", "POST", PersistentStartPath, "start", nil, nil, false, 201, ""},
		{"rotate", "POST", PersistentRefreshPath, "rotate", nil, nil, false, 200, ""},
		{"end", "DELETE", PersistentRefreshPath, "end", nil, nil, false, 204, ""},
		{"unknown route", "POST", "/v1/sessions/other", "", nil, nil, false, 404, "NOT_FOUND"},
		{"start GET", "GET", PersistentStartPath, "", nil, nil, false, 405, "METHOD_NOT_ALLOWED"},
		{"start DELETE", "DELETE", PersistentStartPath, "", nil, nil, false, 405, "METHOD_NOT_ALLOWED"},
		{"refresh PUT", "PUT", PersistentRefreshPath, "", nil, nil, false, 405, "METHOD_NOT_ALLOWED"},
		{"query", "POST", PersistentStartPath + "?actorId=other", "", nil, nil, false, 400, "INVALID_REQUEST"},
		{"body", "POST", PersistentStartPath, "", func(r *http.Request) { r.ContentLength = 2 }, nil, false, 400, "INVALID_REQUEST"},
		{"streaming", "POST", PersistentRefreshPath, "", func(r *http.Request) { r.ContentLength = -1; r.TransferEncoding = []string{"chunked"} }, nil, false, 400, "INVALID_REQUEST"},
		{"content type", "POST", PersistentStartPath, "", func(r *http.Request) { r.Header.Set("Content-Type", "application/json") }, nil, false, 400, "INVALID_REQUEST"},
		{"missing bearer", "POST", PersistentStartPath, "", func(r *http.Request) { r.Header.Del("Authorization") }, nil, false, 401, "UNAUTHORIZED"},
		{"malformed bearer", "POST", PersistentRefreshPath, "", func(r *http.Request) { r.Header.Set("Authorization", "Bearer invalid") }, nil, false, 401, "UNAUTHORIZED"},
		{"duplicate bearer", "POST", PersistentRefreshPath, "", func(r *http.Request) { r.Header.Add("Authorization", "Bearer "+token) }, nil, false, 401, "UNAUTHORIZED"},
		{"missing owner", "POST", PersistentStartPath, "", nil, nil, true, 503, "OWNER_UNAVAILABLE"},
		{"start conflict", "POST", PersistentStartPath, "start", nil, ErrPersistenceExists, false, 409, "CONFLICT"},
		{"rotate conflict", "POST", PersistentRefreshPath, "rotate", nil, ErrRecentRefreshConflict, false, 409, "CONFLICT"},
		{"revoked refresh", "POST", PersistentRefreshPath, "rotate", nil, ErrUnauthorized, false, 401, "UNAUTHORIZED"},
		{"revoked logout", "DELETE", PersistentRefreshPath, "end", nil, ErrUnauthorized, false, 401, "UNAUTHORIZED"},
		{"owner outage", "POST", PersistentRefreshPath, "rotate", nil, errors.New("owner unavailable"), false, 503, "OWNER_UNAVAILABLE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := &persistentHTTPFixture{t: t, digest: digest, operation: tc.operation, err: tc.ownerErr, grant: grant, rotation: rotation}
			var owner PersistentOwner = f
			if tc.noOwner {
				owner = nil
			}
			req := httptest.NewRequest(tc.method, tc.path, nil)
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("X-Actor-ID", "forged-other-account")
			req.Header.Set("X-Role", "operator")
			if tc.path == PersistentRefreshPath {
				req.Header.Set("X-Session-Context", "customer:fixture-customer:"+family)
				f.expected = &SessionContext{ActorID: "fixture-customer", Role: "customer", FamilyID: family}
			}
			if tc.mutate != nil {
				tc.mutate(req)
			}
			rec := httptest.NewRecorder()
			NewPersistentSessionHandler(owner).ServeHTTP(rec, req)
			wantCalls := 0
			if tc.operation != "" {
				wantCalls = 1
			}
			if rec.Code != tc.status || f.calls != wantCalls {
				t.Fatalf("status=%d calls=%d want=%d/%d body=%s", rec.Code, f.calls, tc.status, wantCalls, rec.Body.String())
			}
			for header, want := range map[string]string{"Cache-Control": "no-store", "Pragma": "no-cache", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Access-Control-Allow-Origin": ""} {
				if rec.Header().Get(header) != want {
					t.Fatalf("unexpected %s header", header)
				}
			}
			if strings.Contains(rec.Body.String(), token) || strings.Contains(rec.Body.String(), "forged-other-account") {
				t.Fatal("caller credential or forged actor leaked")
			}
			if tc.status == http.StatusUnauthorized && rec.Header().Get("WWW-Authenticate") == "" {
				t.Fatal("missing authentication challenge")
			}
			if tc.status == http.StatusNoContent {
				if rec.Body.Len() != 0 {
					t.Fatal("logout must have no body")
				}
				return
			}
			var want any
			switch tc.status {
			case http.StatusCreated:
				want = grant
			case http.StatusOK:
				want = rotation
			default:
				want = map[string]string{"error": tc.code}
			}
			expected, err := json.Marshal(want)
			if err != nil {
				t.Fatal(err)
			}
			var actualValue, expectedValue any
			if err = json.Unmarshal(rec.Body.Bytes(), &actualValue); err != nil {
				t.Fatal(err)
			}
			if err = json.Unmarshal(expected, &expectedValue); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(actualValue, expectedValue) {
				t.Fatalf("unexpected response for %s", tc.name)
			}
		})
	}
}

func TestPersistentLifetimeRoleBoundary(t *testing.T) {
	for _, tc := range []struct {
		name, role       string
		isolatedOriginal bool
		idle, absolute   int
	}{
		{"customer", "customer", false, 30 * 24 * 60, 90 * 24 * 60},
		{"merchant", "merchant", false, 30 * 24 * 60, 90 * 24 * 60},
		{"captain", "captain", false, 30 * 24 * 60, 90 * 24 * 60},
		{"ordinary operator", "operator", false, 8 * 60, 12 * 60},
		{"isolated original operator", "operator", true, 24 * 60, 24 * 60},
		{"original actor customer role", "customer", true, 30 * 24 * 60, 90 * 24 * 60},
		{"unknown role", "unknown", true, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			idle, absolute := persistentLifetime(tc.role, tc.isolatedOriginal)
			if idle != tc.idle || absolute != tc.absolute {
				t.Fatalf("lifetime=%d/%d want=%d/%d", idle, absolute, tc.idle, tc.absolute)
			}
		})
	}
}

func TestPersistentFamilyContextAdmission(t *testing.T) {
	const family = "01234567-89ab-4def-8123-456789abcdef"
	for _, tc := range []struct {
		values         []string
		browser, valid bool
		want           *SessionContext
	}{
		{nil, true, true, nil},
		{[]string{"customer:a"}, false, true, &SessionContext{ActorID: "a", Role: "customer"}},
		{[]string{"customer:a"}, true, false, nil},
		{[]string{"customer:a%3Ab:" + family}, false, true, &SessionContext{ActorID: "a:b", Role: "customer", FamilyID: family}},
		{[]string{"customer:a%3Ab:" + family}, true, true, &SessionContext{ActorID: "a:b", Role: "customer", FamilyID: family}},
		{[]string{"customer:a:"}, false, false, nil},
		{[]string{"customer:a:" + strings.ToUpper(family)}, false, false, nil},
		{[]string{"customer:a:" + family + ":extra"}, false, false, nil},
		{[]string{"customer:a:" + family, "customer:a:" + family}, true, false, nil},
	} {
		got, ok := parseSessionContext(tc.values, tc.browser)
		if ok != tc.valid || !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("context parse mismatch: %v %t", got, ok)
		}
	}
	exact := &SessionContext{ActorID: "a", Role: "customer", FamilyID: family}
	if !exact.exact() || !exact.matches("a", "customer", family) ||
		exact.matches("a", "customer", "11234567-89ab-4def-8123-456789abcdef") ||
		exact.matches("a", "merchant", family) || exact.matches("b", "customer", family) {
		t.Fatal("exact family expectation did not isolate actor, role and family")
	}

	token, digest := testToken(110)
	for _, tc := range []struct {
		name, method string
		headers      []string
		expected     *SessionContext
		ownerErr     error
		status       int
	}{
		{"missing exact context", "DELETE", nil, nil, nil, 400},
		{"actor and role without family", "POST", []string{"customer:a"}, nil, nil, 400},
		{"expired access not required", "DELETE", []string{"customer:fixture-%D8%B9:" + family}, &SessionContext{ActorID: "fixture-\u0639", Role: "customer", FamilyID: family}, nil, 204},
		{"wrong actor with exact family", "DELETE", []string{"customer:other:" + family}, &SessionContext{ActorID: "other", Role: "customer", FamilyID: family}, ErrPersistentContextChanged, 409},
		{"duplicate context", "DELETE", []string{"customer:a", "customer:b"}, nil, nil, 400},
		{"bad encoding", "DELETE", []string{"customer:%FF"}, nil, nil, 400},
		{"coalesced values", "DELETE", []string{"customer:a,customer:b"}, nil, nil, 400},
		{"escaped comma is data", "DELETE", []string{"customer:a%2Cb:" + family}, &SessionContext{ActorID: "a,b", Role: "customer", FamilyID: family}, nil, 204},
		{"invalid role", "DELETE", []string{"unknown:a"}, nil, nil, 400},
		{"empty actor", "DELETE", []string{"customer:"}, nil, nil, 400},
		{"exact native rotation", "POST", []string{"customer:a:" + family}, &SessionContext{ActorID: "a", Role: "customer", FamilyID: family}, ErrPersistentContextChanged, 409},
		{"exact native retirement", "DELETE", []string{"customer:a:" + family}, &SessionContext{ActorID: "a", Role: "customer", FamilyID: family}, ErrPersistentContextChanged, 409},
		{"same actor and role with a different family", "POST", []string{"customer:a:11234567-89ab-4def-8123-456789abcdef"}, &SessionContext{ActorID: "a", Role: "customer", FamilyID: "11234567-89ab-4def-8123-456789abcdef"}, ErrPersistentContextChanged, 409},
		{"rotation rejects duplicate context", "POST", []string{"customer:a", "customer:b"}, nil, nil, 400},
		{"rotation rejects malformed context", "POST", []string{"customer:%FF"}, nil, nil, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			operation := "end"
			if tc.method == "POST" {
				operation = "rotate"
			}
			f := &persistentHTTPFixture{t: t, digest: digest, operation: operation, expected: tc.expected, err: tc.ownerErr}
			r := httptest.NewRequest(tc.method, PersistentRefreshPath, nil)
			r.Header.Set("Authorization", "Bearer "+token)
			for _, v := range tc.headers {
				r.Header.Add("X-Session-Context", v)
			}
			w := httptest.NewRecorder()
			NewPersistentSessionHandler(f).ServeHTTP(w, r)
			calls := 1
			if tc.status == 400 {
				calls = 0
			}
			if w.Code != tc.status || f.calls != calls {
				t.Fatalf("status=%d calls=%d body=%s", w.Code, f.calls, w.Body.String())
			}
		})
	}
}
