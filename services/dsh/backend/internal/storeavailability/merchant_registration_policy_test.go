package storeavailability

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"github.com/lib/pq"
)

func registrationPolicyFixture() StoreRegistrationPolicyChange {
	return StoreRegistrationPolicyChange{
		CityID: "sanaa", Relation: "MARKETPLACE", OperationID: "admission-policy-001",
		ExpectedVersion: 0, Enabled: true, TermsVersion: "merchant-terms-v1",
		TermsText: "Isolated Merchant Store registration; no financial or publication activation.",
		Reason:    "Operator approved isolated Store admission",
	}
}
func TestRegistrationPolicyValidationAndOperatorAuthorization(t *testing.T) {
	valid := registrationPolicyFixture()
	if !validStoreRegistrationPolicyChange(valid) {
		t.Fatal("valid policy rejected")
	}
	unicode := valid
	unicode.TermsText = strings.Repeat("😀", 4000)
	if !validStoreRegistrationPolicyChange(unicode) {
		t.Fatal("four thousand Unicode terms codepoints must be admitted")
	}
	for _, mutate := range []func(*StoreRegistrationPolicyChange){
		func(v *StoreRegistrationPolicyChange) { v.OperationID = "bad" },
		func(v *StoreRegistrationPolicyChange) { v.CityID = "sanaa/other" },
		func(v *StoreRegistrationPolicyChange) { v.Relation = "OTHER" },
		func(v *StoreRegistrationPolicyChange) { v.ExpectedVersion = -1 },
		func(v *StoreRegistrationPolicyChange) { v.TermsVersion = "../unsafe" },
		func(v *StoreRegistrationPolicyChange) { v.TermsText = "  " },
		func(v *StoreRegistrationPolicyChange) { v.TermsText = strings.Repeat("x", 4001) },
		func(v *StoreRegistrationPolicyChange) { v.Reason = "" },
		func(v *StoreRegistrationPolicyChange) { v.Reason = "\u0001bad" },
	} {
		input := valid
		mutate(&input)
		if validStoreRegistrationPolicyChange(input) {
			t.Fatalf("invalid policy accepted: %+v", input)
		}
	}
	for _, tc := range []struct {
		label    string
		identity IdentitySessions
		method   string
		path     string
		bearer   bool
		body     string
		origin   string
		status   int
	}{
		{"unauthenticated", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, "PATCH", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", false, "{}", "", 401},
		{"customer role", fakeIdentity{actor: VerifiedActor{Subject: "customer-a", Role: "customer"}}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 403},
		{"merchant role", fakeIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 403},
		{"operator without policy right", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permissionDenied: true}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 403},
		{"invalid city", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, "GET", "/v1/operators/cities/CITY_INVALID/store-registration-policy/MARKETPLACE", true, "", "", 400},
		{"invalid relation", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/SHADOW", true, "", "", 400},
		{"invalid PATCH relation", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, "PATCH", "/v1/operators/cities/sanaa/store-registration-policy/SHADOW", true, "", "", 400},
		{"query injected", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE?actorId=other", true, "", "", 400},
		{"HEAD disallowed", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, "HEAD", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 405},
		{"invalid JSON", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, "PATCH", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, `{"unexpected":"field"}`, "", 400},
		{"cross-origin", fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, "PATCH", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "{}", "https://untrusted.invalid", 403},
		{"identity unavailable", unavailableIdentitySessionAdapter{}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 503},
	} {
		t.Run(tc.label, func(t *testing.T) {
			service := &MerchantStoreRegistrar{identity: tc.identity, grants: &PostgresStoreGrants{}}
			handler, err := NewStoreRegistrationPolicyHandler(service)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			if tc.bearer {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
			}
			if tc.method == "PATCH" {
				req.Header.Set("Content-Type", "application/json")
			}
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			out := httptest.NewRecorder()
			handler.ServeHTTP(out, req)
			if out.Code != tc.status {
				t.Fatalf("got %d want %d: %s", out.Code, tc.status, out.Body.String())
			}
		})
	}
	if _, err := NewStoreRegistrationPolicyHandler(nil); !errors.Is(err, ErrStoreOwnerUnavailable) {
		t.Fatalf("nil policy owner accepted: %v", err)
	}
}

func TestStoreRegistrationPolicyRealPostgresAuthorizationAndReconciliation(t *testing.T) {
	db, ctx, schema, dsn := merchantFixture(t, "registration_policy", 55*time.Second)
	db.SetMaxOpenConns(12)
	var err error

	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+".service_cities(id,active) VALUES('sanaa',true)"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+".verticals(id,active) VALUES('grocery',true)"); err != nil {
		t.Fatal(err)
	}
	grants, err := NewPostgresStoreGrants(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	operator, err := NewMerchantStoreRegistrar(fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, grants)
	if err != nil {
		t.Fatal(err)
	}
	merchant, err := NewMerchantStoreRegistrar(fakeIdentity{actor: VerifiedActor{Subject: "merchant-a", Role: MerchantRole}}, grants)
	if err != nil {
		t.Fatal(err)
	}
	endpoint := "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE"
	handler, err := NewStoreRegistrationPolicyHandler(operator)
	if err != nil {
		t.Fatal(err)
	}
	call := func(method string, body any) (int, []byte) {
		t.Helper()
		var encoded []byte
		if body != nil {
			encoded, _ = json.Marshal(body)
		}
		req := httptest.NewRequest(method, endpoint, bytes.NewReader(encoded))
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		out := httptest.NewRecorder()
		handler.ServeHTTP(out, req)
		if out.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("policy response cacheable")
		}
		return out.Code, out.Body.Bytes()
	}
	if status, body := call("GET", nil); status != 200 || !bytes.Contains(body, []byte(`"version":0`)) {
		t.Fatalf("initial policy should be closed: %d %s", status, body)
	}
	pre, err := merchant.Options(ctx, "synthetic")
	if err != nil || len(pre.Choices) != 0 {
		t.Fatalf("unconfigured admission should be closed: %+v %v", pre, err)
	}
	first := registrationPolicyFixture()
	status, body := call("PATCH", first)
	var firstResponse StoreRegistrationPolicyResult
	if status != 200 || json.Unmarshal(body, &firstResponse) != nil || firstResponse.Replay ||
		firstResponse.Policy.Version != 1 || !firstResponse.Policy.Enabled {
		t.Fatalf("operator initial admission failed: %d %s", status, body)
	}
	// A replay may already be committed when the current grant disappears.
	// Do not disclose its receipt or misclassify it as a rejected command.
	originalIdentity := operator.identity
	operator.identity = &policyPublicationIdentity{withdrawal: "grant"}
	withdrawnPayload, err := json.Marshal(first)
	if err != nil {
		t.Fatal(err)
	}
	withdrawnRequest := httptest.NewRequest("PATCH", endpoint, bytes.NewReader(withdrawnPayload))
	withdrawnRequest.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
	withdrawnRequest.Header.Set("Content-Type", "application/json")
	withdrawnResponse := httptest.NewRecorder()
	handler.ServeHTTP(withdrawnResponse, withdrawnRequest)
	operator.identity = originalIdentity
	if withdrawnResponse.Code != 503 || !bytes.Contains(withdrawnResponse.Body.Bytes(), []byte("OPERATION_RESULT_UNKNOWN")) {
		t.Fatalf("withdrawn grant disclosed registration receipt: %d %s", withdrawnResponse.Code, withdrawnResponse.Body.String())
	}
	// A command key is scoped to the whole business intent, not just the JSON
	// body. Changing the URL-bound city or relation must never replay another policy.
	otherRelation := first
	otherRelation.Relation = "DIRECT"
	if _, err = operator.ApplyRegistrationPolicy(ctx, "operator-a", otherRelation); !errors.Is(err, ErrOperationConflict) {
		t.Fatalf("one operation key replayed a different relation: %v", err)
	}
	otherCity := first
	otherCity.CityID = "aden"
	if _, err = operator.ApplyRegistrationPolicy(ctx, "operator-a", otherCity); !errors.Is(err, ErrOperationConflict) {
		t.Fatalf("one operation key replayed a different city: %v", err)
	}
	status, body = call("PATCH", first)
	var replay StoreRegistrationPolicyResult
	if status != 200 || json.Unmarshal(body, &replay) != nil || !replay.Replay || replay.Policy.Version != 1 {
		t.Fatalf("policy idempotent replay failed: %d %s", status, body)
	}
	changed := first
	changed.TermsText = "Different hidden terms"
	if status, body = call("PATCH", changed); status != 409 {
		t.Fatalf("same operation, different payload admitted: %d %s", status, body)
	}
	current, err := operator.ReadRegistrationPolicy(ctx, "sanaa", "MARKETPLACE")
	if err != nil || current.Version != 1 || current.TermsText != first.TermsText {
		t.Fatalf("policy readback failed: %+v %v", current, err)
	}
	choices, err := merchant.Options(ctx, "synthetic")
	if err != nil || len(choices.Choices) != 1 || choices.Choices[0].TermsText != first.TermsText {
		t.Fatalf("Merchant not shown versioned terms: %+v %v", choices, err)
	}
	storeInput := merchantRegisterFixture()
	registered, err := merchant.Register(ctx, "synthetic", storeInput)
	if err != nil || registered.Store.ID == "" || registered.Store.Published {
		t.Fatalf("verified Merchant Store was not persisted unpublished: %+v %v", registered, err)
	}
	disable := first
	disable.OperationID = "admission-policy-002"
	disable.ExpectedVersion = 1
	disable.Enabled = false
	disable.Reason = "Operator closed new registrations without unpublishing existing Stores"
	status, body = call("PATCH", disable)
	if status != 200 {
		t.Fatalf("disabling new admissions failed: %d %s", status, body)
	}
	newInput := storeInput
	newInput.OperationID = "registration-merchant-a-002"
	if _, err = merchant.Register(ctx, "synthetic", newInput); !errors.Is(err, ErrRegistrationClosed) {
		t.Fatalf("new Store admitted after policy closure: %v", err)
	}
	again, err := merchant.Register(ctx, "synthetic", storeInput)
	if err != nil || !again.Replay || again.Store.ID != registered.Store.ID {
		t.Fatalf("existing Store command not reconciled: %+v %v", again, err)
	}
	stale := disable
	stale.OperationID = "admission-policy-003"
	if status, body = call("PATCH", stale); status != 409 {
		t.Fatalf("stale policy write accepted: %d %s", status, body)
	}
	overwrite := disable
	overwrite.OperationID = "admission-policy-004"
	overwrite.ExpectedVersion = 2
	overwrite.TermsText = "New terms hidden behind existing version"
	if status, body = call("PATCH", overwrite); status != 409 {
		t.Fatalf("immutable consent text silently replaced: %d %s", status, body)
	}
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	var policies, commands int
	err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_registration_policies").Scan(&policies)
	if err != nil || policies != 1 {
		t.Fatalf("unexpected policy rows: %d %v", policies, err)
	}
	err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_registration_policy_commands").Scan(&commands)
	if err != nil || commands != 2 {
		t.Fatalf("replay wrote duplicate audit rows: %d %v", commands, err)
	}
	// The immutable audit rows must be visible through the same owner with
	// scoped keyset pagination. Replay and rejected writes add no history.
	newest, err := operator.ReadRegistrationPolicyHistory(ctx, "sanaa", "MARKETPLACE", 1, 0)
	if err != nil || newest.CityID != "sanaa" || newest.Relation != "MARKETPLACE" || len(newest.Entries) != 1 || newest.Entries[0].Version != 2 ||
		newest.Entries[0].Enabled || newest.NextBeforeVersion != "2" {
		t.Fatalf("bad latest policy history: %+v %v", newest, err)
	}
	older, err := operator.ReadRegistrationPolicyHistory(ctx, "sanaa", "MARKETPLACE", 1, 2)
	if err != nil || older.CityID != "sanaa" || older.Relation != "MARKETPLACE" || len(older.Entries) != 1 || older.Entries[0].Version != 1 ||
		!older.Entries[0].Enabled || older.NextBeforeVersion != "" {
		t.Fatalf("bad older policy history: %+v %v", older, err)
	}
	unrelated, err := operator.ReadRegistrationPolicyHistory(ctx, "sanaa", "DIRECT", 10, 0)
	if err != nil || unrelated.CityID != "sanaa" || unrelated.Relation != "DIRECT" || len(unrelated.Entries) != 0 {
		t.Fatalf("history crossed Store relation: %+v %v", unrelated, err)
	}
	historyRequest := httptest.NewRequest("GET", endpoint+"/history?limit=1", nil)
	historyRequest.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
	historyResponse := httptest.NewRecorder()
	handler.ServeHTTP(historyResponse, historyRequest)
	if historyResponse.Code != 200 || historyResponse.Header().Get("Cache-Control") != "no-store" ||
		!bytes.Contains(historyResponse.Body.Bytes(), []byte(`"nextBeforeVersion":"2"`)) ||
		!bytes.Contains(historyResponse.Body.Bytes(), []byte(`"cityId":"sanaa"`)) ||
		!bytes.Contains(historyResponse.Body.Bytes(), []byte(`"relation":"MARKETPLACE"`)) {
		t.Fatalf("Operator policy history GET failed: %d %s", historyResponse.Code, historyResponse.Body.String())
	}
	var enabled bool
	var version int64
	err = independent.QueryRowContext(ctx, "SELECT version,enabled FROM "+schema+".store_registration_policies WHERE city_id='sanaa' AND relation='MARKETPLACE'").Scan(&version, &enabled)
	if err != nil || version != 2 || enabled {
		t.Fatalf("policy closure not durable: %d %v %v", version, enabled, err)
	}
	if _, err = independent.ExecContext(ctx, "DELETE FROM "+schema+".store_registration_policy_commands WHERE actor_id='operator-a'"); err == nil {
		t.Fatal("immutable Operator policy audit allowed deletion")
	}
	// Exercise the final representable transition in this disposable owner.
	if _, err = independent.ExecContext(ctx, "UPDATE "+schema+".store_registration_policies SET version=9007199254740990,enabled=true WHERE city_id='sanaa' AND relation='MARKETPLACE'"); err != nil {
		t.Fatal(err)
	}
	terminal := disable
	terminal.OperationID = "admission-policy-terminal"
	terminal.ExpectedVersion = 9007199254740990
	invalid := terminal
	invalid.Enabled = true
	if status, body = call("PATCH", invalid); status != 400 {
		t.Fatalf("terminal enabled transition admitted: %d %s", status, body)
	}
	for _, query := range []string{
		"UPDATE " + schema + ".store_registration_policies SET version=9007199254740991,enabled=true WHERE city_id='sanaa' AND relation='MARKETPLACE'",
		"UPDATE " + schema + ".store_registration_policies SET version=9007199254740992,enabled=false WHERE city_id='sanaa' AND relation='MARKETPLACE'",
		"INSERT INTO " + schema + ".store_registration_policy_commands(actor_id,operation_id,request_hash,city_id,relation,result_version,enabled,terms_version,change_reason) VALUES('operator-a','invalid-terminal',repeat('a',64),'sanaa','MARKETPLACE',9007199254740991,true,'merchant-terms-v1','invalid terminal')",
	} {
		_, err = independent.ExecContext(ctx, query)
		var constraint *pq.Error
		if !errors.As(err, &constraint) || constraint.Code != "23514" {
			t.Fatalf("expected CHECK violation for %s: %v", query, err)
		}
	}
	status, body = call("PATCH", terminal)
	var final StoreRegistrationPolicyResult
	if status != 200 || json.Unmarshal(body, &final) != nil || final.Policy.Version != 9007199254740991 || final.Policy.Enabled || final.Replay {
		t.Fatalf("terminal closure failed: %d %s", status, body)
	}
	status, body = call("PATCH", terminal)
	if status != 200 || json.Unmarshal(body, &final) != nil || !final.Replay || final.Policy.Version != 9007199254740991 {
		t.Fatalf("terminal closure replay failed: %d %s", status, body)
	}
	terminalHistory, err := operator.ReadRegistrationPolicyHistory(ctx, "sanaa", "MARKETPLACE", 1, 0)
	if err != nil || len(terminalHistory.Entries) != 1 || terminalHistory.Entries[0].Version != 9007199254740991 || terminalHistory.Entries[0].Enabled {
		t.Fatalf("terminal history invalid: %+v %v", terminalHistory, err)
	}
	var published bool
	if err = independent.QueryRowContext(ctx, "SELECT published FROM "+schema+".stores WHERE id=$1", registered.Store.ID).Scan(&published); err != nil || published {
		t.Fatalf("closed policy changed existing Store publication: %v %v", published, err)
	}
	// Recheck current authority across reads and before command dispatch.
	for _, tc := range []struct {
		name, method, secondActor string
		resolveErr, permissionErr error
		want                      int
	}{
		{"current unchanged", "GET", "", nil, nil, 200},
		{"current revoked", "GET", "", ErrUnauthorized, nil, 401},
		{"current other actor", "GET", "operator-b", nil, nil, 403},
		{"current permission lost", "GET", "", nil, ErrForbidden, 403},
		{"current identity unavailable", "GET", "", ErrIdentityUnavailable, nil, 503},
		{"command revoked", "PATCH", "", ErrUnauthorized, nil, 401},
		{"command other actor", "PATCH", "operator-b", nil, nil, 403},
		{"command permission lost", "PATCH", "", nil, ErrForbidden, 403},
		{"command identity unavailable", "PATCH", "", ErrIdentityUnavailable, nil, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			id := &fulfillmentTransportIdentity{secondActor: tc.secondActor, secondResolveErr: tc.resolveErr, secondPermissionErr: tc.permissionErr}
			scoped, err := NewMerchantStoreRegistrar(id, grants)
			if err != nil {
				t.Fatal(err)
			}
			h, err := NewStoreRegistrationPolicyHandler(scoped)
			if err != nil {
				t.Fatal(err)
			}
			target := endpoint
			var body []byte
			if tc.method == "PATCH" {
				target = strings.Replace(endpoint, "MARKETPLACE", "DIRECT", 1)
				command := registrationPolicyFixture()
				command.OperationID = "authority-" + strings.ReplaceAll(tc.name, " ", "-")
				body, err = json.Marshal(command)
				if err != nil {
					t.Fatal(err)
				}
			}
			r := httptest.NewRequest(tc.method, target, bytes.NewReader(body))
			r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("verified"))
			if tc.method == "PATCH" {
				r.Header.Set("Content-Type", "application/json")
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.want || id.resolves != 2 || w.Header().Get("Cache-Control") != "no-store" {
				t.Errorf("status=%d want=%d resolves=%d body=%s", w.Code, tc.want, id.resolves, w.Body.String())
			}
			if tc.want != 200 && (bytes.Contains(w.Body.Bytes(), []byte(first.TermsText)) || bytes.Contains(w.Body.Bytes(), []byte("\"policy\":"))) {
				t.Error("revoked authority received private policy evidence")
			}
		})
	}
	// A failed owner read must not release an invented current policy.
	closed, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	if err = closed.Close(); err != nil {
		t.Fatal(err)
	}
	unavailableGrants, err := NewPostgresStoreGrants(closed, schema)
	if err != nil {
		t.Fatal(err)
	}
	unavailableOwner, err := NewMerchantStoreRegistrar(fakeIdentity{actor: VerifiedActor{Subject: "operator-a", Role: OperatorRole}, permission: "platform_policies"}, unavailableGrants)
	if err != nil {
		t.Fatal(err)
	}
	unavailableHandler, err := NewStoreRegistrationPolicyHandler(unavailableOwner)
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest("GET", endpoint, nil)
	request.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
	response := httptest.NewRecorder()
	unavailableHandler.ServeHTTP(response, request)
	if response.Code != 503 || bytes.Contains(response.Body.Bytes(), []byte(first.TermsText)) {
		t.Fatalf("failed owner read admitted: %d %s", response.Code, response.Body.String())
	}

	var directCommands int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_registration_policy_commands WHERE relation='DIRECT'").Scan(&directCommands); err != nil || directCommands != 0 {
		t.Errorf("stale authorization persisted %d commands: %v", directCommands, err)
	}

}

func TestRegistrationRevisionExactDomain(t *testing.T) {
	for _, tc := range []struct {
		expected int64
		enabled  bool
		valid    bool
	}{
		{0, true, true},
		{9007199254740989, true, true},
		{9007199254740990, true, false},
		{9007199254740990, false, true},
		{9007199254740991, false, false},
		{9007199254740992, false, false},
		{9223372036854775807, false, false},
	} {
		change := registrationPolicyFixture()
		change.ExpectedVersion, change.Enabled = tc.expected, tc.enabled
		if got := validStoreRegistrationPolicyChange(change); got != tc.valid {
			t.Errorf("expected=%d enabled=%v: got %v want %v", tc.expected, tc.enabled, got, tc.valid)
		}
	}
	for _, v := range []int64{9007199254740991, 9007199254740992, 9223372036854775807} {
		input := merchantRegisterFixture()
		input.PolicyVersion = v
		if err := validateMerchantRegistration(input); !errors.Is(err, ErrRegistrationInvalid) {
			t.Errorf("unusable enabled registration revision %d accepted: %v", v, err)
		}
	}
}
