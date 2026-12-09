package policies

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type policyTestIdentity struct {
	actor            identityaccess.VerifiedActor
	denied           bool
	permissionDenied bool
}

func (x policyTestIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	if x.denied {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return x.actor, nil
}
func (x policyTestIdentity) RequireOperatorPermission(_ context.Context, _ string, actor, permission string) error {
	if x.permissionDenied || x.actor.Subject != actor || x.actor.Role != identityaccess.OperatorRole || (permission != "platform_policies" && permission != "operations" && permission != "merchant") {
		return identityaccess.ErrForbidden
	}
	return nil
}

func (x policyTestIdentity) RequireOperatorPermissions(ctx context.Context, token, actor string, scopes []string) error {
	if len(scopes) != 2 || scopes[0] != "platform_policies" || (scopes[1] != "operations" && scopes[1] != "merchant") {
		return identityaccess.ErrForbidden
	}
	if x.permissionDenied || x.actor.Subject != actor || x.actor.Role != identityaccess.OperatorRole {
		return identityaccess.ErrForbidden
	}
	return nil
}

type recordedCityPolicyReader struct {
	reads int
	value CityPolicy
	err   error
}

func (reader *recordedCityPolicyReader) ReadCityPolicy(_ context.Context, cityID string) (CityPolicy, error) {
	reader.reads++
	if reader.err != nil {
		return CityPolicy{}, reader.err
	}
	result := reader.value
	result.CityID = cityID
	return result, nil
}

type exactCityPolicyOwner struct {
	value CityPolicy
	page  CityPolicyHistoryPage
}

func (o exactCityPolicyOwner) ReadCityPolicy(context.Context, string) (CityPolicy, error) {
	return o.value, nil
}
func (o exactCityPolicyOwner) ReadCityPolicyHistory(context.Context, string, int, int64) (CityPolicyHistoryPage, error) {
	return o.page, nil
}
func (o exactCityPolicyOwner) ApplyCityPolicy(context.Context, string, CityPolicyChange) (CityPolicy, bool, error) {
	return o.value, false, nil
}

func TestCityPolicyProjectionFailsClosed(t *testing.T) {
	const path = "/v1/operators/cities/city-a/store-availability-policy"
	const payload = `{"operationId":"city-policy-001","expectedVersion":1,"maxPauseSeconds":100,"maxPreparationMinutes":20,"reason":"Reviewed"}`
	valid := CityPolicy{CityID: "city-a", Version: 2, MaxPauseSeconds: 100, MaxPreparationMinutes: 20, ChangedByActor: "operator-a", ChangeReason: "Reviewed", UpdatedAt: time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)}
	id := policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}
	request := func(t *testing.T, o exactCityPolicyOwner, method, target string, want int) {
		t.Helper()
		h, err := MountCityPolicyRoutes(http.NewServeMux(), id, o, o)
		if err != nil {
			t.Fatal(err)
		}
		body := ""
		if method == "PATCH" {
			body = payload
		}
		r := httptest.NewRequest(method, target, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
		if method != "GET" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != want {
			t.Errorf("%s %s status=%d want=%d body=%s", method, target, w.Code, want, w.Body.String())
		}
		if method == "GET" && target == path && o.value.Version == 0 && want == 200 && strings.TrimSpace(w.Body.String()) != `{"cityId":"city-a","version":0}` {
			t.Errorf("absence must expose only the city and zero version: %s", w.Body.String())
		}
		if want != 200 && strings.Contains(w.Body.String(), `"changedByActor"`) {
			t.Error("invalid projection exposed")
		}
	}
	request(t, exactCityPolicyOwner{value: valid}, "GET", path, 200)
	request(t, exactCityPolicyOwner{value: valid}, "PATCH", path, 200)
	empty := CityPolicy{CityID: "city-a"}
	request(t, exactCityPolicyOwner{value: empty}, "GET", path, 200)
	request(t, exactCityPolicyOwner{value: empty}, "PATCH", path, 503)
	request(t, exactCityPolicyOwner{page: CityPolicyHistoryPage{CityID: "city-a", Entries: []CityPolicy{empty}}}, "GET", path+"/history", 503)
	for name, alter := range map[string]func(*CityPolicy){
		"foreign city":    func(p *CityPolicy) { p.CityID = "city-b" },
		"malformed actor": func(p *CityPolicy) { p.ChangedByActor = "operator\u0085x" },
		"oversized actor": func(p *CityPolicy) { p.ChangedByActor = strings.Repeat("ش", 65) },
		"unsafe version":  func(p *CityPolicy) { p.Version = 9007199254740992 },
		"zero version":    func(p *CityPolicy) { p.Version = 0 },
		"invalid bounds":  func(p *CityPolicy) { p.MaxPauseSeconds = 31536001 },
		"invalid reason":  func(p *CityPolicy) { p.ChangeReason = " Reviewed" },
		"invalid time":    func(p *CityPolicy) { p.UpdatedAt = time.Time{} },
	} {
		t.Run(name, func(t *testing.T) {
			bad := valid
			alter(&bad)
			o := exactCityPolicyOwner{value: bad, page: CityPolicyHistoryPage{CityID: "city-a", Entries: []CityPolicy{bad}}}
			request(t, o, "GET", path, 503)
			request(t, o, "PATCH", path, 503)
			request(t, o, "GET", path+"/history", 503)
		})
	}
	for name, alter := range map[string]func(*CityPolicy){
		"other actor":   func(p *CityPolicy) { p.ChangedByActor = "operator-b" },
		"other version": func(p *CityPolicy) { p.Version = 3 },
		"other reason":  func(p *CityPolicy) { p.ChangeReason = "Different" },
		"other limits":  func(p *CityPolicy) { p.MaxPreparationMinutes = 21 },
	} {
		t.Run(name, func(t *testing.T) {
			bad := valid
			alter(&bad)
			request(t, exactCityPolicyOwner{value: bad}, "PATCH", path, 503)
		})
	}
	older := valid
	older.Version = 1
	request(t, exactCityPolicyOwner{page: CityPolicyHistoryPage{CityID: "city-a", Entries: []CityPolicy{valid, older}, NextBeforeVersion: "1"}}, "GET", path+"/history?limit=2", 200)
	for _, page := range []CityPolicyHistoryPage{
		{CityID: "city-b", Entries: []CityPolicy{}},
		{CityID: "city-a", Entries: nil},
		{CityID: "city-a", Entries: []CityPolicy{older, valid}},
		{CityID: "city-a", Entries: []CityPolicy{valid, valid}},
		{CityID: "city-a", Entries: []CityPolicy{valid, older}, NextBeforeVersion: "2"},
		{CityID: "city-a", Entries: []CityPolicy{valid}, NextBeforeVersion: "2"},
	} {
		request(t, exactCityPolicyOwner{page: page}, "GET", path+"/history?limit=2", 503)
	}
	request(t, exactCityPolicyOwner{page: CityPolicyHistoryPage{CityID: "city-a", Entries: []CityPolicy{valid}}}, "GET", path+"/history?beforeVersion=2", 503)
}

func TestCityPolicyReadRequiresCurrentPlatformPoliciesPermission(t *testing.T) {
	for _, tc := range []struct {
		name, token, path, method string
		identity                  identityaccess.Sessions
		sourceErr                 error
		wantStatus, wantReads     int
	}{
		{"authorized operator", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, nil, 200, 1},
		{"missing session", "", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, nil, 401, 0},
		{"revoked session", "revoked", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{denied: true}, nil, 401, 0},
		{"merchant is not operator", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, nil, 403, 0},
		{"operator without platform_policies", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}, permissionDenied: true}, nil, 403, 0},
		{"invalid city ID", "verified", "/v1/operators/cities/CITY!/store-availability-policy", "GET", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, nil, 400, 0},
		{"query input forbidden", "verified", "/v1/operators/cities/city-a/store-availability-policy?actorId=other", "GET", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, nil, 400, 0},
		{"no authorized policy default", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, storeaccess.ErrPolicyUnavailable, 503, 1},
		{"unavailable Identity", "verified", "/v1/operators/cities/city-a/store-availability-policy", "GET", unavailableIdentitySessionAdapter{}, nil, 503, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &recordedCityPolicyReader{value: CityPolicy{Version: 2, MaxPauseSeconds: 900, MaxPreparationMinutes: 40, ChangedByActor: "operator-a", ChangeReason: "Reviewed city limits", UpdatedAt: time.Date(2026, 11, 15, 12, 0, 0, 0, time.UTC)}, err: tc.sourceErr}
			handler, err := MountCityPolicyRoutes(http.NewServeMux(), tc.identity, repo)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, tc.path, nil)
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
			}
			result := httptest.NewRecorder()
			handler.ServeHTTP(result, req)
			if result.Code != tc.wantStatus || repo.reads != tc.wantReads {
				t.Fatalf("status=%d reads=%d wantStatus=%d wantReads=%d body=%s", result.Code, repo.reads, tc.wantStatus, tc.wantReads, result.Body.String())
			}
			if result.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("policy read was cacheable")
			}
			if tc.wantStatus == 200 {
				var got CityPolicy
				if err := json.Unmarshal(result.Body.Bytes(), &got); err != nil {
					t.Fatal(err)
				}
				if got.CityID != "city-a" || got.Version != 2 || got.MaxPauseSeconds != 900 ||
					got.MaxPreparationMinutes != 40 || got.ChangedByActor != "operator-a" {
					t.Fatalf("not canonical city policy: %+v", got)
				}
			}
		})
	}
}

type unavailableIdentitySessionAdapter struct{}

func (unavailableIdentitySessionAdapter) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
}
func (unavailableIdentitySessionAdapter) RequireOperatorPermission(context.Context, string, string, string) error {
	return identityaccess.ErrIdentityUnavailable
}

func TestCityPolicyReadDeniesUnsupportedMethods(t *testing.T) {
	repo := &recordedCityPolicyReader{}
	identity := policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}
	handler, err := MountCityPolicyRoutes(http.NewServeMux(), identity, repo)
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"POST", "PATCH", "DELETE", "HEAD"} {
		req := httptest.NewRequest(method, "/v1/operators/cities/city-a/store-availability-policy", nil)
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, req)
		if result.Code != http.StatusMethodNotAllowed || repo.reads != 0 {
			t.Fatalf("%s status=%d reads=%d", method, result.Code, repo.reads)
		}
	}
	if _, err = MountCityPolicyRoutes(http.NewServeMux(), nil, repo); !errors.Is(err, identityaccess.ErrUnauthorized) {
		t.Fatal("nil Identity source accepted")
	}
	if _, err = MountCityPolicyRoutes(http.NewServeMux(), identity, nil); !errors.Is(err, storeaccess.ErrPolicyUnavailable) {
		t.Fatal("nil DSH source accepted")
	}
}

func TestOperationalPolicyCurrentOperatorLifecycle(t *testing.T) {
	const path = "/v1/operators/cities/city-a/store-availability-policy"
	const payload = `{"operationId":"city-policyaaa","expectedVersion":0,"maxPauseSeconds":0,"maxPreparationMinutes":0,"reason":"Reviewed"}`
	for _, tc := range []struct {
		name     string
		identity identityaccess.Sessions
		want     int
	}{
		{"valid", &testfixture.FulfillmentTransportIdentity{}, 200},
		{"revoked", &testfixture.FulfillmentTransportIdentity{SecondResolveErr: identityaccess.ErrUnauthorized}, 401},
		{"changed", &testfixture.FulfillmentTransportIdentity{SecondActor: "operator-b"}, 403},
		{"grant-revoked", &testfixture.FulfillmentTransportIdentity{SecondPermissionErr: identityaccess.ErrForbidden}, 403},
		{"identity-unavailable", &testfixture.FulfillmentTransportIdentity{SecondResolveErr: identityaccess.ErrIdentityUnavailable}, 503},
		{"empty-actor", policyTestIdentity{actor: identityaccess.VerifiedActor{Role: identityaccess.OperatorRole}}, 401},
		{"control-actor", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator\u0001", Role: identityaccess.OperatorRole}}, 401},
		{"invalid-utf8", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator\xff", Role: identityaccess.OperatorRole}}, 401},
		{"oversize-actor", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: strings.Repeat("ش", 65), Role: identityaccess.OperatorRole}}, 401},
		{"exact-byte-boundary", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: strings.Repeat("ش", 64), Role: identityaccess.OperatorRole}}, 200},
	} {
		for _, method := range []string{"GET", "PATCH"} {
			t.Run(tc.name+"/"+method, func(t *testing.T) {
				// Each request gets its own current-session sequence.
				id := tc.identity
				if seq, ok := id.(*testfixture.FulfillmentTransportIdentity); ok {
					copy := *seq
					id = &copy
				}
				reader := &recordedCityPolicyReader{value: CityPolicy{Version: 1, ChangedByActor: "operator-a", ChangeReason: "Reviewed", UpdatedAt: time.Date(2026, 11, 15, 12, 0, 0, 0, time.UTC)}}
				writer := &recordingPolicyWriter{}
				h, err := MountCityPolicyRoutes(http.NewServeMux(), id, reader, writer)
				if err != nil {
					t.Fatal(err)
				}
				req := httptest.NewRequest(method, path, nil)
				if method == "PATCH" {
					req = httptest.NewRequest(method, path, strings.NewReader(payload))
					req.Header.Set("Content-Type", "application/json")
				}
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
				w := httptest.NewRecorder()
				h.ServeHTTP(w, req)
				wantWrites := 0
				if method == "PATCH" && tc.want == 200 {
					wantWrites = 1
				}
				if w.Code != tc.want || writer.count != wantWrites || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("status=%d want=%d writes=%d want=%d body=%s", w.Code, tc.want, writer.count, wantWrites, w.Body.String())
				}
				if tc.want != 200 && strings.Contains(w.Body.String(), `"version"`) {
					t.Fatal("private policy leaked")
				}
			})
		}
	}
	for _, tc := range []struct{ method, suffix, body string }{
		{"GET", "?", ""}, {"GET", "", "unexpected"}, {"PATCH", "?", payload},
	} {
		t.Run("framing/"+tc.method+tc.suffix, func(t *testing.T) {
			reader := &recordedCityPolicyReader{}
			writer := &recordingPolicyWriter{}
			h, err := MountCityPolicyRoutes(http.NewServeMux(), policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, reader, writer)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, path+tc.suffix, strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != 400 || reader.reads != 0 || writer.count != 0 {
				t.Fatalf("status=%d reads=%d writes=%d", w.Code, reader.reads, writer.count)
			}
		})
	}
}

func TestPolicyBrowserAuthorizationAndSettlement(t *testing.T) {
	const origin = "http://localhost:13000"
	const path = "/v1/operators/cities/city-a/store-availability-policy"
	const body = `{"operationId":"city-policy-001","expectedVersion":1,"maxPauseSeconds":100,"maxPreparationMinutes":20,"reason":"Reviewed"}`
	valid := CityPolicy{CityID: "city-a", Version: 2, MaxPauseSeconds: 100, MaxPreparationMinutes: 20, ChangedByActor: "operator-a", ChangeReason: "Reviewed", UpdatedAt: time.Now().UTC()}
	for _, tc := range []struct {
		name, method, operation, source, token string
		revoke                                 int
		role                                   identityaccess.ActorRole
		status, calls                          int
	}{
		{"read", "GET", "getCityStoreOperationalPolicy", origin, strings.Repeat("A", 91), 0, identityaccess.OperatorRole, 200, 2},
		{"write", "PATCH", "replaceCityStoreOperationalPolicy", origin, strings.Repeat("A", 91), 0, identityaccess.OperatorRole, 200, 3},
		{"wrong purpose", "PATCH", "getCityStoreOperationalPolicy", origin, strings.Repeat("A", 91), 0, identityaccess.OperatorRole, 401, 1},
		{"revoked read", "GET", "getCityStoreOperationalPolicy", origin, strings.Repeat("A", 91), 2, identityaccess.OperatorRole, 403, 2},
		{"revoked before write", "PATCH", "replaceCityStoreOperationalPolicy", origin, strings.Repeat("A", 91), 2, identityaccess.OperatorRole, 403, 2},
		{"revoked after write", "PATCH", "replaceCityStoreOperationalPolicy", origin, strings.Repeat("A", 91), 3, identityaccess.OperatorRole, 503, 3},
		{"merchant", "GET", "getCityStoreOperationalPolicy", origin, strings.Repeat("A", 91), 0, identityaccess.MerchantRole, 403, 1},
		{"native in browser", "GET", "getCityStoreOperationalPolicy", origin, testfixture.Bearer("verified"), 0, identityaccess.OperatorRole, 403, 0},
		{"foreign origin", "GET", "getCityStoreOperationalPolicy", "http://foreign.localhost:13000", strings.Repeat("A", 91), 0, identityaccess.OperatorRole, 403, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &policyBrowserTestIdentity{operation: tc.operation, revoke: tc.revoke, role: tc.role}
			owner := exactCityPolicyOwner{value: valid}
			h, err := MountCityPolicyRoutes(http.NewServeMux(), identity, owner, owner)
			if err != nil {
				t.Fatal(err)
			}
			payload := ""
			if tc.method == "PATCH" {
				payload = body
			}
			req := httptest.NewRequest(tc.method, path, strings.NewReader(payload))
			req.Header.Set("Origin", tc.source)
			req.Header.Set("Authorization", "Bearer "+tc.token)
			if payload != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			w := httptest.NewRecorder()
			browseraccess.Private(h, map[string]bool{origin: true}).ServeHTTP(w, req)
			if w.Code != tc.status || identity.calls != tc.calls || identity.native != 0 {
				t.Fatalf("status=%d calls=%d native=%d body=%s", w.Code, identity.calls, identity.native, w.Body.String())
			}
			if tc.status != 200 && strings.Contains(w.Body.String(), "changedByActor") {
				t.Fatal("disclosed owner receipt")
			}
		})
	}
}

type policyBrowserTestIdentity struct {
	operation             string
	revoke, calls, native int
	role                  identityaccess.ActorRole
}

func (i *policyBrowserTestIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.native++
	return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
}
func (i *policyBrowserTestIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	i.native++
	return identityaccess.ErrForbidden
}
func (i *policyBrowserTestIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if token != strings.Repeat("A", 91) || operation != i.operation {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	if i.calls == i.revoke {
		return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
	}
	return identityaccess.VerifiedActor{Subject: "operator-a", Role: i.role}, nil
}

func TestPolicyEmptyRequestRepresentationAcrossOwners(t *testing.T) {
	identity := policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}
	owner := &PostgresPolicySource{}
	city, err := MountCityPolicyRoutes(http.NewServeMux(), identity, owner)
	if err != nil {
		t.Fatal(err)
	}
	registration, err := MountStoreRegistrationPolicyRoutes(http.NewServeMux(), identity, owner)
	if err != nil {
		t.Fatal(err)
	}
	const base = "/v1/operators/cities/sanaa/"
	for _, route := range []struct {
		path    string
		handler http.Handler
	}{
		{base + "store-availability-policy", city}, {base + "store-availability-policy/history", city},
		{base + "delivery-policy", city}, {base + "fulfillment-policy/DIRECT", city},
		{base + "store-registration-policy/DIRECT", registration}, {base + "store-registration-policy/DIRECT/history", registration},
	} {
		for name, alter := range testfixture.InvalidEmptyRepresentations() {
			t.Run(route.path+"/"+name, func(t *testing.T) {
				r := httptest.NewRequest("GET", route.path, nil)
				r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
				alter(r)
				w := httptest.NewRecorder()
				route.handler.ServeHTTP(w, r)
				if w.Code != 400 || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("representation admitted: %d %s", w.Code, w.Body)
				}
			})
		}
	}
}
