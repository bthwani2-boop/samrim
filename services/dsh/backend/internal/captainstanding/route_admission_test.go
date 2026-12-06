package captainstanding

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

// Canonical URL escaping of opaque Unicode actor IDs is permitted. Alternate
// encodings of an already canonical request target are not alternate routes.
func TestCaptainOwnerRouteAliasAdmission(t *testing.T) {
	for _, tc := range []struct {
		name, method, path, body string
		interest                 bool
	}{
		{"standing", "GET", CaptainStandingPath, "", false},
		{"eligibility", "GET", CaptainEligibilityPath, "", false},
		{"application read", "GET", CaptainApplicationPath, "", false},
		{"application submit", "POST", CaptainApplicationPath, "", false},
		{"operator list", "GET", OperatorCaptainsPath, "", false},
		{"operator detail", "GET", operatorCaptainPrefix + "captain-17/standing", "", false},
		{"operator change", "PATCH", operatorCaptainPrefix + "captain-17/standing", `{"status":"APPROVED","expectedVersion":1,"operationId":"approval-001","reason":"verified"}`, false},
		{"interest submit", "POST", CaptainInterestPath, validInterestJSON, true},
		{"interest list", "GET", OperatorCaptainInterestPath, "", true},
		{"interest contact", "PATCH", OperatorCaptainInterestPath + "/42/contact", `{"contacted":true}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &fakeStandingRepository{standing: Standing{ActorID: "captain-17", Status: Pending, Version: 1}}
			identity := &fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-1", Role: identityaccess.OperatorRole}, allow: true}
			intake := &memoryInterestRepo{entries: []Interest{{ID: 42}}}
			var h interface {
				http.Handler
				AllowsMethod(*http.Request, string) bool
			}
			if tc.interest {
				h = NewInterestHTTPHandler(NewInterestService(interestIdentity{allow: true}, intake)).(*interestHTTPHandler)
			} else {
				h = NewHTTPHandler(NewService(identity, repo)).(*HTTPHandler)
			}
			canonical := httptest.NewRequest(tc.method, tc.path, nil)
			if !h.AllowsMethod(canonical, tc.method) {
				t.Fatal("canonical route refused")
			}
			alias := strings.Replace(tc.path, "/v1/", "/%761/", 1)
			r := httptest.NewRequest(tc.method, alias, strings.NewReader(tc.body))
			if r.URL.RawPath == "" || r.URL.Path != tc.path {
				t.Fatal("invalid alias fixture")
			}
			if h.AllowsMethod(r, tc.method) {
				t.Error("preflight admitted alternate encoding")
			}
			r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("operator-test-token"))
			if tc.body != "" {
				r.Header.Set("Content-Type", "application/json")
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != http.StatusNotFound || identity.permissions != 0 || repo.changes != 0 || len(intake.inserts) != 0 || intake.entries[0].Contacted {
				t.Errorf("alias reached owner: status=%d permissions=%d effects=%d/%d/%v", w.Code, identity.permissions, repo.changes, len(intake.inserts), intake.entries[0].Contacted)
			}
		})
	}
}

func TestCaptainOwnerActorSegmentSpellings(t *testing.T) {
	h := NewHTTPHandler(NewService(&fakeIdentity{}, &fakeStandingRepository{})).(*HTTPHandler)
	for _, tc := range []struct {
		target string
		want   bool
	}{
		{operatorCaptainPrefix + "actor-a/standing", true},
		{operatorCaptainPrefix + "%D8%B9/standing", true},
		{operatorCaptainPrefix + "\u0639/standing", true},
		{operatorCaptainPrefix + "actor%3A17/standing", true},
		{operatorCaptainPrefix + "%61ctor-a/standing", false},
		{operatorCaptainPrefix + "actor-a/st%61nding", false},
		{"/%761/operators/captains/\u0639/standing", false},
		{operatorCaptainPrefix + "actor%2Fother/standing", false},
	} {
		r := httptest.NewRequest(http.MethodGet, tc.target, nil)
		if h.AllowsMethod(r, http.MethodGet) != tc.want {
			t.Errorf("route %q: want %v", tc.target, tc.want)
		}
	}
}
