package captainstanding

import (
	"context"
	"encoding/json"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type memoryInterestRepo struct {
	inserts []InterestSubmission
	entries []Interest
}

func (r *memoryInterestRepo) Insert(_ context.Context, submission InterestSubmission) error {
	r.inserts = append(r.inserts, submission)
	return nil
}
func (r *memoryInterestRepo) List(_ context.Context, filter InterestFilter) (InterestPage, error) {
	return InterestPage{Items: r.entries}, nil
}
func (r *memoryInterestRepo) MarkContacted(ctx context.Context, id int64, actorID string, confirm func(context.Context) error) (Interest, error) {
	for i := range r.entries {
		if r.entries[i].ID == id {
			if err := checkCommitAuthority(ctx, confirm); err != nil {
				return Interest{}, err
			}
			r.entries[i].Contacted = true
			return r.entries[i], nil
		}
	}
	return Interest{}, ErrNotFound
}

type interestIdentity struct{ allow bool }

func (i interestIdentity) ResolveCurrentSession(_ context.Context, bearer string) (identityaccess.VerifiedActor, error) {
	if bearer != testfixture.Bearer("operator-test-token") {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return identityaccess.VerifiedActor{Subject: "operator-1", Role: identityaccess.OperatorRole}, nil
}
func (i interestIdentity) RequireOperatorPermission(_ context.Context, _ string, _ string, _ string) error {
	if !i.allow {
		return identityaccess.ErrForbidden
	}
	return nil
}

const validInterestJSON = `{"name":"محمد أحمد","phone":"771234567","city":"صنعاء","district":"التحرير","vehicleType":"MOTORCYCLE","plateRegistered":true,"phoneType":"SMART","experienced":false}`

func interestCall(h http.Handler, method, path, body, bearer string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(bearer))
	}
	result := httptest.NewRecorder()
	h.ServeHTTP(result, req)
	return result
}

func TestPublicCaptainInterestIsAnonymousOneWayIntake(t *testing.T) {
	repo := &memoryInterestRepo{}
	h := NewInterestHTTPHandler(NewInterestService(nil, repo))
	result := interestCall(h, http.MethodPost, CaptainInterestPath, validInterestJSON, "")
	if result.Code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d: %s", result.Code, result.Body)
	}
	if len(repo.inserts) != 1 || repo.inserts[0].Phone != "771234567" {
		t.Fatalf("submission was not forwarded to DSH owner: %#v", repo.inserts)
	}
	var response map[string]any
	if err := json.Unmarshal(result.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if response["received"] != true || len(response) != 1 {
		t.Fatalf("one way response leaked status or role: %#v", response)
	}
	if result.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("privacy headers missing")
	}
}

func TestPublicCaptainInterestRejectsInvalidOrExcessiveSubmissions(t *testing.T) {
	repo := &memoryInterestRepo{}
	h := NewInterestHTTPHandler(NewInterestService(nil, repo))
	cases := []string{
		`{"name":"م","phone":"771234567","city":"صنعاء","district":"التحرير","vehicleType":"MOTORCYCLE","plateRegistered":true,"phoneType":"SMART","experienced":false}`,
		strings.Replace(validInterestJSON, `"phone":"771234567"`, `"phone":"111111111"`, 1),
		strings.Replace(validInterestJSON, `"phoneType":"SMART"`, `"phoneType":"SMART","status":"APPROVED"`, 1),
		strings.Replace(validInterestJSON, `"phone":"771234567"`, `"phone":"771234567","phone":"778888888"`, 1),
		strings.Repeat("x", 4096),
	}
	for _, body := range cases {
		result := interestCall(h, http.MethodPost, CaptainInterestPath, body, "")
		if result.Code != http.StatusBadRequest {
			t.Fatalf("expected invalid request 400 for %q, got %d", body[:min(len(body), 60)], result.Code)
		}
	}
	if len(repo.inserts) != 0 {
		t.Fatal("invalid submissions persisted")
	}
}

func TestCaptainInterestReviewRequiresCurrentOperationsPermission(t *testing.T) {
	repo := &memoryInterestRepo{entries: []Interest{{ID: 42, Name: "محمد أحمد", Phone: "771234567"}}}
	h := NewInterestHTTPHandler(NewInterestService(interestIdentity{allow: false}, repo))
	for _, bearer := range []string{"", "operator-test-token"} {
		got := interestCall(h, http.MethodGet, OperatorCaptainInterestPath, "", bearer)
		expected := http.StatusUnauthorized
		if bearer != "" {
			expected = http.StatusForbidden
		}
		if got.Code != expected {
			t.Fatalf("got %d expected %d for %q", got.Code, expected, bearer)
		}
	}
	allowed := NewInterestHTTPHandler(NewInterestService(interestIdentity{allow: true}, repo))
	got := interestCall(allowed, http.MethodGet, OperatorCaptainInterestPath, "", "operator-test-token")
	if got.Code != http.StatusOK {
		t.Fatalf("authorized operator review failed: %d %s", got.Code, got.Body)
	}
	changed := interestCall(allowed, http.MethodPatch, OperatorCaptainInterestPath+"/42/contact", `{"contacted":true}`, "operator-test-token")
	if changed.Code != http.StatusOK || !repo.entries[0].Contacted {
		t.Fatalf("contact flag not persisted: %d", changed.Code)
	}
}

func TestPublicCaptainInterestRateLimitIsBoundedPerRemoteAddress(t *testing.T) {
	repo := &memoryInterestRepo{}
	h := NewInterestHTTPHandler(NewInterestService(nil, repo))
	call := func(remote string) int {
		r := httptest.NewRequest(http.MethodPost, CaptainInterestPath, strings.NewReader(validInterestJSON))
		r.RemoteAddr = remote
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	for i := 0; i < 120; i++ {
		if status := call("192.0.2.1:1234"); status != http.StatusAccepted {
			t.Fatalf("request %d: %d", i, status)
		}
	}
	if status := call("192.0.2.1:5678"); status != http.StatusTooManyRequests {
		t.Fatalf("rate limit across ports: %d", status)
	}
	if len(repo.inserts) != 120 {
		t.Fatalf("blocked request reached repository: %d", len(repo.inserts))
	}
	if status := call("192.0.2.2:1234"); status != http.StatusAccepted {
		t.Fatalf("independent address rejected: %d", status)
	}
	if len(repo.inserts) != 121 {
		t.Fatalf("independent request not forwarded: %d", len(repo.inserts))
	}
}

func TestCaptainInterestFilterAdmitsCompleteContractDomain(t *testing.T) {
	city := strings.Repeat("\U0001f600", 80)
	values := url.Values{"city": {city}, "vehicle": {"MOTORCYCLE"}, "contacted": {"false"}, "limit": {"50"}}
	handler := NewInterestHTTPHandler(NewInterestService(interestIdentity{allow: true}, &memoryInterestRepo{entries: []Interest{}}))
	for _, before := range []string{"", "9007199254740991"} {
		if before != "" {
			values.Set("before", before)
		}
		filter, err := interestFilter(values.Encode())
		if err != nil || filter.City != city || filter.Limit != 50 || filter.VehicleType != "MOTORCYCLE" || filter.Contacted == nil || *filter.Contacted {
			t.Errorf("valid complete filter rejected: %v", err)
		}
		if got := interestCall(handler, http.MethodGet, OperatorCaptainInterestPath+"?"+values.Encode(), "", "operator-test-token"); got.Code != 200 {
			t.Errorf("valid complete HTTP filter rejected: %d", got.Code)
		}
	}
	for _, raw := range []string{"city=", "vehicle=", "city=x", "city=%FF", "city=" + url.QueryEscape(city+"x"), "city=ab&city=cd", "before=01", "unknown=x", strings.Repeat("x", 2049)} {
		if _, err := interestFilter(raw); err == nil {
			t.Errorf("invalid filter accepted: %.40s", raw)
		}
	}
}

func TestPublicCaptainInterestAdmitsCompleteContractDomain(t *testing.T) {
	yes := true
	input := InterestSubmission{
		Name: strings.Repeat("\U0001f600", 100), Phone: "+967771234567",
		City: strings.Repeat("\U0001f600", 80), District: strings.Repeat("\U0001f600", 100),
		VehicleType: "MOTORCYCLE", PlateRegistered: &yes, PhoneType: "SMART",
		Experienced: true, ExperienceDetails: strings.Repeat("\U0001f600", 200),
	}
	raw, err := json.Marshal(input)
	if err != nil || len(raw) <= 2048 {
		t.Fatalf("invalid fixture: %d %v", len(raw), err)
	}
	escaped := strings.ReplaceAll(string(raw), "\U0001f600", "\\ud83d\\ude00")
	if len(escaped) <= 5760 {
		t.Fatal("escaped fixture does not exercise the complete domain")
	}
	repo := &memoryInterestRepo{}
	h := NewInterestHTTPHandler(NewInterestService(nil, repo))
	for _, body := range []string{string(raw), escaped, escaped + strings.Repeat(" ", 8192-len(escaped))} {
		got := interestCall(h, http.MethodPost, CaptainInterestPath, body, "")
		if got.Code != http.StatusAccepted {
			t.Errorf("valid representation of %d bytes: got %d", len(body), got.Code)
		}
	}
	oversized := escaped + strings.Repeat(" ", 8193-len(escaped))
	if got := interestCall(h, http.MethodPost, CaptainInterestPath, oversized, ""); got.Code != http.StatusBadRequest {
		t.Errorf("oversized representation: got %d", got.Code)
	}
	if len(repo.inserts) != 3 {
		t.Fatalf("expected three admitted representations, got %d", len(repo.inserts))
	}
	for _, got := range repo.inserts {
		if got.Name != input.Name || got.City != input.City || got.District != input.District ||
			got.ExperienceDetails != input.ExperienceDetails || got.Phone != "771234567" {
			t.Fatal("owner fields changed during decoding")
		}
	}
}

func TestCaptainInterestExactIdentityDomain(t *testing.T) {
	const max int64 = 9007199254740991
	const token = "operator-test-token"
	repo := &memoryInterestRepo{entries: []Interest{{ID: max}, {ID: max - 1}}}
	h := NewInterestHTTPHandler(NewInterestService(interestIdentity{allow: true}, repo))
	for _, path := range []string{OperatorCaptainInterestPath + "?before=9007199254740992", OperatorCaptainInterestPath + "?before=9223372036854775807"} {
		if got := interestCall(h, http.MethodGet, path, "", token); got.Code != 400 {
			t.Errorf("unsafe cursor accepted: %d", got.Code)
		}
	}
	for _, id := range []string{"9007199254740992", "9223372036854775807"} {
		path := OperatorCaptainInterestPath + "/" + id + "/contact"
		if got := interestCall(h, http.MethodPatch, path, "{\"contacted\":true}", token); got.Code != 400 {
			t.Errorf("unsafe contact id accepted: %d", got.Code)
		}
	}
	if got := interestCall(h, http.MethodPatch, OperatorCaptainInterestPath+"/9007199254740991/contact", "{\"contacted\":true}", token); got.Code != 200 || !repo.entries[0].Contacted {
		t.Fatalf("last exact identity not contactable: %d", got.Code)
	}
	repo.entries = []Interest{{ID: max + 1}}
	if got := interestCall(h, http.MethodGet, OperatorCaptainInterestPath, "", token); got.Code != 503 {
		t.Errorf("unsafe owner identity published: %d", got.Code)
	}
}

type interestBrowserIdentity struct {
	operation                string
	role                     string
	calls, revokedAt, native int
}

func (i *interestBrowserIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.native++
	return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
}
func (i *interestBrowserIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	i.native++
	return identityaccess.ErrForbidden
}
func (i *interestBrowserIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if operation != i.operation || token != strings.Repeat("A", 91) {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	if i.calls == i.revokedAt {
		return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
	}
	return identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.ActorRole(strings.ToUpper(i.role))}, nil
}
func TestCaptainInterestBrowserReviewPrivacyAndMutationSettlement(t *testing.T) {
	const origin = "http://localhost:13000"
	const grant = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	for _, tc := range []struct {
		name, method, op, source, token, role string
		revokedAt, status, calls              int
		contacted                             bool
	}{
		{"read", "GET", "listOperatorCaptainInterest", origin, grant, "operator", 0, 200, 2, false},
		{"contact", "PATCH", "markOperatorCaptainInterestContacted", origin, grant, "operator", 0, 200, 3, true},
		{"wrong purpose", "PATCH", "listOperatorCaptainInterest", origin, grant, "operator", 0, 401, 1, false},
		{"revoked", "GET", "listOperatorCaptainInterest", origin, grant, "operator", 1, 403, 1, false},
		{"revoked after read", "GET", "listOperatorCaptainInterest", origin, grant, "operator", 2, 403, 2, false},
		{"revoked before contact commit", "PATCH", "markOperatorCaptainInterestContacted", origin, grant, "operator", 2, 403, 2, false},
		{"revoked after contact", "PATCH", "markOperatorCaptainInterestContacted", origin, grant, "operator", 3, 503, 3, true},
		{"foreign role", "GET", "listOperatorCaptainInterest", origin, grant, "merchant", 0, 403, 1, false},
		{"native credential", "GET", "listOperatorCaptainInterest", origin, testfixture.Bearer("operator-test-token"), "operator", 0, 403, 0, false},
		{"foreign origin", "GET", "listOperatorCaptainInterest", "http://foreign.localhost:13000", grant, "operator", 0, 403, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &memoryInterestRepo{entries: []Interest{{ID: 42, InterestSubmission: InterestSubmission{Name: "Synthetic Candidate", Phone: "771234567"}}}}
			id := &interestBrowserIdentity{operation: tc.op, role: tc.role, revokedAt: tc.revokedAt}
			h := browseraccess.Private(NewInterestHTTPHandler(NewInterestService(id, repo)), map[string]bool{origin: true})
			path, body := OperatorCaptainInterestPath, ""
			if tc.method == "PATCH" {
				path += "/42/contact"
				body = `{"contacted":true}`
			}
			req := httptest.NewRequest(tc.method, path, strings.NewReader(body))
			req.Header.Set("Origin", tc.source)
			req.Header.Set("Authorization", "Bearer "+tc.token)
			req.Header.Set("X-Bthwani-Owner-Operation", "getCurrentCaptainStanding")
			if body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != tc.status || id.calls != tc.calls || id.native != 0 || repo.entries[0].Contacted != tc.contacted {
				t.Fatalf("status=%d calls=%d native=%d contacted=%t body=%s", w.Code, id.calls, id.native, repo.entries[0].Contacted, w.Body)
			}
			if tc.status != 200 && strings.Contains(w.Body.String(), "771234567") {
				t.Fatal("private candidate escaped")
			}
		})
	}
}

func TestCaptainInterestRejectsEmptyRepresentationViolations(t *testing.T) {
	repo := &memoryInterestRepo{entries: []Interest{}}
	h := NewInterestHTTPHandler(NewInterestService(interestIdentity{allow: true}, repo))
	for name, alter := range testfixture.InvalidEmptyRepresentations() {
		t.Run(name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, OperatorCaptainInterestPath, nil)
			r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("operator-test-token"))
			alter(r)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != 400 || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("representation admitted: %d %s", w.Code, w.Body)
			}
		})
	}
}

func TestPublicCaptainInterestPlateAdmission(t *testing.T) {
	for _, vehicle := range []struct {
		name          string
		requiresPlate bool
	}{{"MOTORCYCLE", true}, {"ELECTRIC", true}, {"BICYCLE", false}, {"NONE", false}} {
		for _, answer := range []struct {
			name    string
			present bool
			value   any
		}{{"absent", false, nil}, {"false", true, false}, {"true", true, true}, {"null", true, nil}, {"string", true, "true"}} {
			t.Run(vehicle.name+"/"+answer.name, func(t *testing.T) {
				var input map[string]any
				if err := json.Unmarshal([]byte(validInterestJSON), &input); err != nil {
					t.Fatal(err)
				}
				input["vehicleType"] = vehicle.name
				delete(input, "plateRegistered")
				if answer.present {
					input["plateRegistered"] = answer.value
				}
				body, err := json.Marshal(input)
				if err != nil {
					t.Fatal(err)
				}
				repo := &memoryInterestRepo{}
				handler := NewInterestHTTPHandler(NewInterestService(nil, repo))
				result := interestCall(handler, http.MethodPost, CaptainInterestPath, string(body), "")
				plate, boolean := answer.value.(bool)
				accepted := (vehicle.requiresPlate && answer.present && boolean) || (!vehicle.requiresPlate && !answer.present)
				if !accepted {
					if result.Code != http.StatusBadRequest || len(repo.inserts) != 0 {
						t.Fatalf("invalid plate answer admitted: status=%d inserts=%d", result.Code, len(repo.inserts))
					}
					return
				}
				if result.Code != http.StatusAccepted || len(repo.inserts) != 1 {
					t.Fatalf("valid plate answer rejected: status=%d inserts=%d", result.Code, len(repo.inserts))
				}
				stored := repo.inserts[0]
				if stored.VehicleType != vehicle.name || (stored.PlateRegistered != nil) != vehicle.requiresPlate ||
					(vehicle.requiresPlate && *stored.PlateRegistered != plate) {
					t.Fatalf("unexpected stored plate answer: %#v", stored)
				}
			})
		}
	}
}

func TestPublicCaptainInterestExperienceAndTextAdmission(t *testing.T) {
	for _, experienced := range []bool{false, true} {
		for _, detail := range []struct {
			name    string
			present bool
			value   any
			valid   bool
		}{{"absent", false, nil, true}, {"empty", true, "", true}, {"text", true, "Previous work", experienced},
			{"max", true, strings.Repeat("😀", 200), experienced}, {"oversized", true, strings.Repeat("😀", 201), false},
			{"edge", true, " Previous work", false}, {"invisible", true, "Previous\u200bwork", false}, {"null", true, nil, false}} {
			t.Run(detail.name+"/"+map[bool]string{false: "new", true: "experienced"}[experienced], func(t *testing.T) {
				var input map[string]any
				if err := json.Unmarshal([]byte(validInterestJSON), &input); err != nil {
					t.Fatal(err)
				}
				input["experienced"] = experienced
				if detail.present {
					input["experienceDetails"] = detail.value
				}
				body, err := json.Marshal(input)
				if err != nil {
					t.Fatal(err)
				}
				repo := &memoryInterestRepo{}
				handler := NewInterestHTTPHandler(NewInterestService(nil, repo))
				result := interestCall(handler, http.MethodPost, CaptainInterestPath, string(body), "")
				if detail.valid {
					if result.Code != http.StatusAccepted || len(repo.inserts) != 1 {
						t.Fatalf("valid experience refused: status=%d inserts=%d", result.Code, len(repo.inserts))
					}
					expected, _ := detail.value.(string)
					if repo.inserts[0].ExperienceDetails != expected {
						t.Fatal("experience changed")
					}
				} else if result.Code != http.StatusBadRequest || len(repo.inserts) != 0 {
					t.Fatalf("invalid experience admitted: status=%d inserts=%d", result.Code, len(repo.inserts))
				}
			})
		}
	}
	for _, field := range []string{"name", "city", "district"} {
		for _, value := range []string{" Test Captain", "Test Captain\u00a0", "Test\u0000Captain", "Test\u0085Captain", "Test\u200bCaptain", "Test\ufeffCaptain"} {
			var input map[string]any
			if err := json.Unmarshal([]byte(validInterestJSON), &input); err != nil {
				t.Fatal(err)
			}
			input[field] = value
			body, err := json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
			repo := &memoryInterestRepo{}
			handler := NewInterestHTTPHandler(NewInterestService(nil, repo))
			result := interestCall(handler, http.MethodPost, CaptainInterestPath, string(body), "")
			if result.Code != http.StatusBadRequest || len(repo.inserts) != 0 {
				t.Fatalf("invalid %s admitted: status=%d inserts=%d", field, result.Code, len(repo.inserts))
			}
		}
	}
}
