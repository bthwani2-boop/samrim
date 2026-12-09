package captainstanding

import (
	"encoding/base64"
	"fmt"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestCaptainHTTPNeverReturnsApprovedStandingWithoutCurrentRoleAndDSHRead(t *testing.T) {
	owner := &fakeStandingRepository{standing: Standing{ActorID: "captain-17", Status: Approved, Version: 3}}
	identity := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CaptainRole}}
	handler := NewHTTPHandler(NewService(identity, owner))
	request := func(method, path, token string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+testfixture.Bearer(token))
		}
		r.Header.Set("X-Actor-ID", "forged-operator")
		r.Header.Set("X-Role", "operator")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	ok := request(http.MethodGet, "/v1/captains/me/standing", "valid-session")
	if ok.Code != http.StatusOK || ok.Header().Get("Cache-Control") != "no-store" ||
		!strings.Contains(ok.Body.String(), `"status":"APPROVED"`) {
		t.Fatalf("authorized standing should be current DSH fact, got %d %s", ok.Code, ok.Body.String())
	}
	identity.actor.Role = identityaccess.CustomerRole
	denied := request(http.MethodGet, "/v1/captains/me/standing", "valid-customer")
	if denied.Code != http.StatusForbidden {
		t.Fatalf("wrong role read Captain standing: %d", denied.Code)
	}
	identity.actor.Role = identityaccess.CaptainRole
	owner.standing.Status = Suspended
	denied = request(http.MethodGet, "/v1/captains/me/standing", "valid-session")
	if denied.Code != http.StatusForbidden {
		t.Fatalf("suspended Captain read APPROVED standing: %d", denied.Code)
	}
	denied = request(http.MethodGet, "/v1/captains/me/standing", "")
	if denied.Code != http.StatusUnauthorized {
		t.Fatalf("missing bearer allowed: %d", denied.Code)
	}
	denied = request(http.MethodPost, "/v1/captains/me/standing", "valid-session")
	if denied.Code != http.StatusMethodNotAllowed {
		t.Fatalf("incorrect method allowed: %d", denied.Code)
	}
	denied = request(http.MethodGet, "/v1/captains/other/standing", "valid-session")
	if denied.Code != http.StatusNotFound {
		t.Fatalf("cross-captain path allowed: %d", denied.Code)
	}
}

func TestCustomerCaptainApplicationHTTPIsPendingAndNotSelfApproved(t *testing.T) {
	owner := &fakeStandingRepository{}
	identity := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CustomerRole}}
	handler := NewHTTPHandler(NewService(identity, owner))
	post := httptest.NewRequest(http.MethodPost, "/v1/actors/me/captain-application", nil)
	post.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified-customer-session"))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, post)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"status":"PENDING"`) {
		t.Fatalf("applicant should remain pending: %d %s", w.Code, w.Body.String())
	}
	identity.actor.Role = identityaccess.CaptainRole
	w = httptest.NewRecorder()
	post = httptest.NewRequest(http.MethodPost, "/v1/actors/me/captain-application", nil)
	post.Header.Set("Authorization", "Bearer "+testfixture.Bearer("captain-session"))
	handler.ServeHTTP(w, post)
	if w.Code != http.StatusForbidden {
		t.Fatalf("Captain session re-applied to self: %d", w.Code)
	}
}

func TestCaptainReviewHTTPAndPreflightAgreeOnActorPath(t *testing.T) {
	owner := &fakeStandingRepository{}
	identity := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-test", Role: identityaccess.OperatorRole}, allow: true}
	handler := &HTTPHandler{service: NewService(identity, owner)}
	for _, actor := range []string{"%00", "a%01b", "a%C2%85b", "%FF", "%5C", "%2F", ".", ".."} {
		for _, method := range []string{http.MethodGet, http.MethodPatch} {
			r := httptest.NewRequest(method, operatorCaptainPrefix+actor+"/standing", nil)
			r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
			if handler.AllowsMethod(r, method) {
				t.Errorf("preflight admitted %s %q", method, actor)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != http.StatusNotFound {
				t.Errorf("%s %q: status=%d", method, actor, w.Code)
			}
		}
	}
	if identity.permissions != 0 || owner.changes != 0 {
		t.Fatal("invalid path reached review authority or mutation")
	}
	for _, actor := range []string{"actor-a", "%EF%BB%BFa", "%D8%B9"} {
		for _, method := range []string{http.MethodGet, http.MethodPatch} {
			r := httptest.NewRequest(method, operatorCaptainPrefix+actor+"/standing", nil)
			if !handler.AllowsMethod(r, method) {
				t.Errorf("valid path rejected: %s %q", method, actor)
			}
		}
	}
}

func TestCaptainOperatorStandingPatchRejectsAmbiguousAndForgedInput(t *testing.T) {
	owner := &fakeStandingRepository{standing: Standing{ActorID: "captain-17", Status: Pending, Version: 1}}
	identity := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-1", Role: identityaccess.OperatorRole}, allow: true}
	handler := NewHTTPHandler(NewService(identity, owner))
	patch := func(body string) int {
		r := httptest.NewRequest(http.MethodPatch, "/v1/operators/captains/captain-17/standing", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("operator-credential"))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Actor-ID", "captain-18")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w.Code
	}
	bad := []string{
		`{"status":"APPROVED","status":"SUSPENDED","expectedVersion":1,"operationId":"approval-001","reason":"verified"}`,
		`{"status":"APPROVED","expectedVersion":1,"operationId":"approval-001","reason":"verified","actingActorId":"forged"}`,
		`{"status":"APPROVED","expectedVersion":0,"operationId":"approval-001","reason":"verified"}`,
		`{"status":"APPROVED","Status":"REVOKED","expectedVersion":1,"operationId":"approval-001","reason":"verified"}`,
		`{"Status":"APPROVED","expectedVersion":1,"operationId":"approval-001","reason":"verified"}`,
		`{"status":"APPROVED","EXPECTEDVERSION":1,"operationId":"approval-001","reason":"verified"}`,
		`{"status":"APPROVED","expectedVersion":1,"operationID":"approval-001","reason":"verified"}`,
		`{"status":"APPROVED","expectedVersion":1,"operationId":"approval-001","Reason":"verified"}`,
	}
	for _, body := range bad {
		if status := patch(body); status != http.StatusBadRequest || owner.changes != 0 {
			t.Fatalf("unsafe patch accepted: status=%d changes=%d", status, owner.changes)
		}
	}
	good := `{"status":"APPROVED","expectedVersion":1,"operationId":"approval-001","reason":"verified"}`
	if status := patch(good); status != http.StatusOK || owner.changes != 1 {
		t.Fatalf("authorized patch failed status=%d changes=%d", status, owner.changes)
	}
	if owner.lastChange.ActorID != "captain-17" || owner.lastChange.ActingActorID != "operator-1" {
		t.Fatalf("forged actor header influenced command owner binding: %+v", owner.lastChange)
	}
}

func TestInactiveCaptainApplicationHTTPReturnsForbiddenInsteadOfInactiveStanding(t *testing.T) {
	for _, status := range []Status{Suspended, Revoked} {
		t.Run(string(status), func(t *testing.T) {
			owner := &fakeStandingRepository{standing: Standing{ActorID: "captain-17", Status: status, Version: 3}}
			identity := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CustomerRole}}
			handler := NewHTTPHandler(NewService(identity, owner))
			request := httptest.NewRequest(http.MethodPost, "/v1/actors/me/captain-application", nil)
			request.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified-customer"))
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != http.StatusForbidden ||
				!strings.Contains(response.Body.String(), "CAPTAIN_NOT_ELIGIBLE") ||
				strings.Contains(response.Body.String(), string(status)) {
				t.Fatalf("inactive applicant leaked status as success: code=%d body=%s", response.Code, response.Body.String())
			}
			if owner.standing.Status != status || owner.standing.Version != 3 {
				t.Fatalf("inactive standing changed during denied application: %+v", owner.standing)
			}
		})
	}
}

func TestCaptainPrivateTransportRejectsAmbiguousCredentialsAndBody(t *testing.T) {
	for _, tc := range []struct {
		name, body, suffix string
		auth               []string
		encoding           string
		want               int
	}{
		{"duplicate authorization", "", "", []string{"Bearer " + testfixture.Bearer("valid-session"), "Bearer " + testfixture.Bearer("another-session")}, "", http.StatusUnauthorized},
		{"embedded whitespace", "", "", []string{"Bearer valid session"}, "", http.StatusUnauthorized},
		{"unexpected body", "{}", "", []string{"Bearer " + testfixture.Bearer("valid-session")}, "", http.StatusBadRequest},
		{"unexpected encoding", "", "", []string{"Bearer " + testfixture.Bearer("valid-session")}, "gzip", http.StatusBadRequest},
		{"unexpected query", "", "?unexpected=1", []string{"Bearer " + testfixture.Bearer("valid-session")}, "", http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &fakeStandingRepository{standing: Standing{ActorID: "captain-17", Status: Approved, Version: 3}}
			h := NewHTTPHandler(NewService(&fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CaptainRole}}, repo))
			r := httptest.NewRequest(http.MethodGet, "/v1/captains/me/standing"+tc.suffix, strings.NewReader(tc.body))
			for _, v := range tc.auth {
				r.Header.Add("Authorization", v)
			}
			if tc.encoding != "" {
				r.Header.Set("Content-Encoding", tc.encoding)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.want || strings.Contains(w.Body.String(), "APPROVED") || repo.changes != 0 {
				t.Fatalf("unexpected admission or disclosure: %d %s", w.Code, w.Body)
			}
		})
	}
}

func TestBrowserCaptainStandingUsesOnlyMatchedGrantAndRechecksAuthority(t *testing.T) {
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	for _, tc := range []struct {
		name, role, path string
		denyAfter        bool
		status, calls    int
	}{
		{"approved", "captain", CaptainStandingPath, false, 200, 2},
		{"revoked during read", "captain", CaptainStandingPath, true, 401, 2},
		{"wrong role", "customer", CaptainStandingPath, false, 503, 1},
		{"customer eligibility", "captain", CaptainEligibilityPath, false, 401, 0},
		{"customer application", "captain", CaptainApplicationPath, false, 401, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if r.Method != "GET" || r.URL.Path != "/v1/internal/browser/owner-session" ||
					r.Header.Get("X-Bthwani-Owner-Operation") != "getCurrentCaptainStanding" ||
					r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("Cookie") != "" {
					t.Error("incorrect owner grant transport")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				if tc.denyAfter && calls == 2 {
					w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
					w.WriteHeader(401)
					fmt.Fprint(w, "{\"error\":\"UNAUTHORIZED\"}")
					return
				}
				fmt.Fprintf(w, "{\"actorId\":\"captain-a\",\"role\":%q,\"sessionExpiresAt\":%q}", tc.role, time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano))
			}))
			defer owner.Close()
			client, err := identityaccess.NewIdentitySessionHTTP(owner.URL)
			if err != nil {
				t.Fatal(err)
			}
			handler := NewHTTPHandler(NewService(client, &fakeStandingRepository{standing: Standing{ActorID: "captain-a", Status: Approved, Version: 1}}))
			r := httptest.NewRequest("GET", tc.path, nil)
			r.Header.Set("Authorization", "Bearer "+token)
			// A hostile browser cannot select an alternate grant purpose.
			r.Header.Set("X-Bthwani-Owner-Operation", "listCurrentCustomerCarts")
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != tc.status || calls != tc.calls {
				t.Fatalf("status=%d calls=%d body=%s", w.Code, calls, w.Body.String())
			}
			if tc.status != 200 && strings.Contains(w.Body.String(), "captain-a") {
				t.Fatal("private actor escaped")
			}
		})
	}
}

func TestOperatorReviewBrowserGrantBoundToMatchedOperation(t *testing.T) {
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	for _, tc := range []struct {
		method, path, operation, body string
		denyAt, want, changes         int
	}{
		{"GET", OperatorCaptainsPath, "listOperatorCaptainStandings", "", 0, 200, 0},
		{"GET", operatorCaptainPrefix + "captain-a/standing", "getOperatorCaptainStanding", "", 0, 200, 0},
		{"PATCH", operatorCaptainPrefix + "captain-a/standing", "changeCaptainStandingByAuthorizedOperator", `{"status":"APPROVED","expectedVersion":1,"operationId":"operation-123","reason":"review"}`, 0, 200, 1},
		{"GET", OperatorCaptainsPath, "listOperatorCaptainStandings", "", 1, 403, 0},
		{"GET", operatorCaptainPrefix + "captain-a/standing", "getOperatorCaptainStanding", "", 2, 403, 0},
		{"PATCH", operatorCaptainPrefix + "captain-a/standing", "changeCaptainStandingByAuthorizedOperator", `{"status":"APPROVED","expectedVersion":1,"operationId":"operation-123","reason":"review"}`, 2, 403, 0},
		{"PATCH", operatorCaptainPrefix + "captain-a/standing", "changeCaptainStandingByAuthorizedOperator", `{"status":"APPROVED","expectedVersion":1,"operationId":"operation-123","reason":"review"}`, 3, 503, 1},
	} {
		t.Run(fmt.Sprintf("%s/%s/%d", tc.method, tc.operation, tc.denyAt), func(t *testing.T) {
			calls := 0
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("X-Bthwani-Owner-Operation") != tc.operation || r.Header.Get("Authorization") != "Bearer "+token {
					t.Error("wrong grant boundary")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				if calls == tc.denyAt {
					w.WriteHeader(403)
					fmt.Fprint(w, `{"error":"FORBIDDEN"}`)
					return
				}
				fmt.Fprintf(w, `{"actorId":"operator-a","role":"operator","sessionExpiresAt":%q}`, time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano))
			}))
			defer owner.Close()
			client, err := identityaccess.NewIdentitySessionHTTP(owner.URL)
			if err != nil {
				t.Fatal(err)
			}
			repo := &fakeStandingRepository{standing: Standing{ActorID: "captain-a", Status: Pending, Version: 1}}
			handler := NewHTTPHandler(NewService(client, repo))
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer "+token)
			req.Header.Set("X-Bthwani-Owner-Operation", "getCurrentCaptainStanding")
			if tc.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			wantCalls := 2
			if tc.method == http.MethodPatch {
				wantCalls = 3
			}
			if tc.denyAt != 0 {
				wantCalls = tc.denyAt
			}
			if w.Code != tc.want || repo.changes != tc.changes || calls != wantCalls {
				t.Fatalf("status=%d calls=%d changes=%d body=%s", w.Code, calls, repo.changes, w.Body)
			}
			if tc.want != 200 && strings.Contains(w.Body.String(), "captain-a") {
				t.Fatal("private receipt escaped")
			}
		})
	}
}

func TestCaptainEmptyRequestRepresentationAcrossStanding(t *testing.T) {
	repo := &fakeStandingRepository{standing: Standing{ActorID: "captain-17", Status: Approved, Version: 3}}
	h := NewHTTPHandler(NewService(&fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "captain-17", Role: identityaccess.CaptainRole}}, repo))
	for _, route := range []struct{ method, path string }{
		{"GET", CaptainStandingPath}, {"GET", CaptainEligibilityPath}, {"GET", CaptainApplicationPath}, {"POST", CaptainApplicationPath},
		{"GET", OperatorCaptainsPath}, {"GET", "/v1/operators/captains/captain-17/standing"},
	} {
		for name, alter := range testfixture.InvalidEmptyRepresentations() {
			t.Run(route.method+"/"+route.path+"/"+name, func(t *testing.T) {
				r := httptest.NewRequest(route.method, route.path, nil)
				r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
				alter(r)
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != 400 || repo.changes != 0 || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("representation admitted: %d %s", w.Code, w.Body)
				}
			})
		}
	}
}

func TestBrowserOperatorReviewAdmitsOwnerActorEncoding(t *testing.T) {
	const origin = "http://localhost:13000"
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	for _, tc := range []struct {
		name, target, actor string
		admitted            bool
	}{
		{"ASCII", operatorCaptainPrefix + "actor-a/standing", "actor-a", true},
		{"Unicode", operatorCaptainPrefix + "%D8%B9/standing", "\u0639", true},
		{"reserved actor character", operatorCaptainPrefix + "actor%3A17/standing", "actor:17", true},
		{"encoded question mark", operatorCaptainPrefix + "actor%3F17/standing", "actor?17", true},
		{"static alias", "/%761/operators/captains/actor-a/standing", "actor-a", false},
		{"redundant escape", operatorCaptainPrefix + "%61ctor-a/standing", "actor-a", false},
		{"suffix alias", operatorCaptainPrefix + "actor-a/st%61nding", "actor-a", false},
		{"encoded separator", operatorCaptainPrefix + "actor%2F17/standing", "actor/17", false},
	} {
		for _, method := range []string{"GET", "PATCH"} {
			t.Run(tc.name+"/"+method, func(t *testing.T) {
				calls := 0
				operation := "getOperatorCaptainStanding"
				body := ""
				if method == "PATCH" {
					operation = "changeCaptainStandingByAuthorizedOperator"
					body = `{"status":"APPROVED","expectedVersion":1,"operationId":"operation-123","reason":"review"}`
				}
				owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls++
					if r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("X-Bthwani-Owner-Operation") != operation || r.Header.Get("Authorization") != "Bearer "+token {
						t.Error("incorrect grant")
					}
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					fmt.Fprintf(w, `{"actorId":"operator-a","role":"operator","sessionExpiresAt":%q}`, time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano))
				}))
				defer owner.Close()
				identity, err := identityaccess.NewIdentitySessionHTTP(owner.URL)
				if err != nil {
					t.Fatal(err)
				}
				repo := &fakeStandingRepository{standing: Standing{ActorID: tc.actor, Status: Pending, Version: 1}}
				h := NewHTTPHandler(NewService(identity, repo))
				mux := http.NewServeMux()
				mux.Handle(operatorCaptainPrefix, h)
				boundary := browseraccess.Private(mux, map[string]bool{origin: true})
				pre := httptest.NewRequest("OPTIONS", tc.target, nil)
				pre.Header.Set("Origin", origin)
				pre.Header.Set("Access-Control-Request-Method", method)
				pre.Header.Set("Access-Control-Request-Headers", "authorization, content-type")
				w := httptest.NewRecorder()
				boundary.ServeHTTP(w, pre)
				wantPre, wantActual, wantCalls, wantChanges, wantOrigin := 403, 403, 0, 0, ""
				if tc.admitted {
					wantPre, wantActual, wantCalls, wantOrigin = 204, 200, 2, origin
					if method == "PATCH" {
						wantChanges = 1
						wantCalls = 3
					}
				}
				if w.Code != wantPre || calls != 0 || w.Header().Get("Access-Control-Allow-Origin") != wantOrigin {
					t.Errorf("preflight status=%d calls=%d", w.Code, calls)
				}
				r := httptest.NewRequest(method, tc.target, strings.NewReader(body))
				r.Header.Set("Origin", origin)
				r.Header.Set("Authorization", "Bearer "+token)
				if body != "" {
					r.Header.Set("Content-Type", "application/json")
				}
				w = httptest.NewRecorder()
				boundary.ServeHTTP(w, r)
				if w.Code != wantActual || calls != wantCalls || repo.changes != wantChanges || w.Header().Get("Access-Control-Allow-Origin") != wantOrigin {
					t.Errorf("actual status=%d calls=%d changes=%d body=%s", w.Code, calls, repo.changes, w.Body)
				}
				if wantChanges != 0 && repo.lastChange.ActorID != tc.actor {
					t.Errorf("wrong target %q", repo.lastChange.ActorID)
				}
			})
		}
	}
}
