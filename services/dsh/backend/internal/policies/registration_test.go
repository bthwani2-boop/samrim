package policies

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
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
		identity identityaccess.Sessions
		method   string
		path     string
		bearer   bool
		body     string
		origin   string
		status   int
	}{
		{"unauthenticated", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, "PATCH", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", false, "{}", "", 401},
		{"customer role", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "customer-a", Role: "customer"}}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 403},
		{"merchant role", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 403},
		{"operator without policy right", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}, permissionDenied: true}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 403},
		{"invalid city", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, "GET", "/v1/operators/cities/CITY_INVALID/store-registration-policy/MARKETPLACE", true, "", "", 400},
		{"invalid relation", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/SHADOW", true, "", "", 400},
		{"invalid PATCH relation", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, "PATCH", "/v1/operators/cities/sanaa/store-registration-policy/SHADOW", true, "", "", 400},
		{"query injected", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE?actorId=other", true, "", "", 400},
		{"HEAD disallowed", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, "HEAD", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 405},
		{"invalid JSON", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, "PATCH", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, `{"unexpected":"field"}`, "", 400},
		{"cross-origin", policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, "PATCH", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "{}", "https://untrusted.invalid", 403},
		{"identity unavailable", unavailableIdentitySessionAdapter{}, "GET", "/v1/operators/cities/sanaa/store-registration-policy/MARKETPLACE", true, "", "", 503},
	} {
		t.Run(tc.label, func(t *testing.T) {
			handler, err := MountStoreRegistrationPolicyRoutes(http.NewServeMux(), tc.identity, &PostgresPolicySource{})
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
	if _, err := MountStoreRegistrationPolicyRoutes(http.NewServeMux(), nil, nil); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("nil policy owner accepted: %v", err)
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
}

func TestRegistrationPolicyProjectionAndReceipt(t *testing.T) {
	change := registrationPolicyFixture()
	now := time.Date(2026, 12, 6, 0, 0, 0, 0, time.UTC)
	policy := StoreRegistrationPolicy{CityID: change.CityID, Relation: change.Relation, Version: 1, Enabled: change.Enabled,
		TermsVersion: change.TermsVersion, TermsText: change.TermsText, ChangedByActor: "operator-a", ChangeReason: change.Reason, UpdatedAt: &now}
	if !matchesRegistrationPolicyChange(policy, "operator-a", change) {
		t.Fatal("original receipt rejected")
	}
	legacy := policy
	legacy.ChangeReason = ""
	if !validRegistrationPolicyProjection(legacy, change.CityID, change.Relation) || matchesRegistrationPolicyChange(legacy, "operator-a", change) {
		t.Fatal("retained policy without old reason must be readable, never a new receipt")
	}
	for _, tc := range []struct {
		name   string
		mutate func(*StoreRegistrationPolicy)
	}{
		{"scope", func(p *StoreRegistrationPolicy) { p.CityID = "aden" }},
		{"relation", func(p *StoreRegistrationPolicy) { p.Relation = "DIRECT" }},
		{"version", func(p *StoreRegistrationPolicy) { p.Version = 2 }},
		{"enabled", func(p *StoreRegistrationPolicy) { p.Enabled = false }},
		{"terms revision", func(p *StoreRegistrationPolicy) { p.TermsVersion = "other-terms" }},
		{"terms text", func(p *StoreRegistrationPolicy) { p.TermsText = "Other terms" }},
		{"actor", func(p *StoreRegistrationPolicy) { p.ChangedByActor = "operator-b" }},
		{"reason", func(p *StoreRegistrationPolicy) { p.ChangeReason = "Other reason" }},
		{"unrepresentable timestamp", func(p *StoreRegistrationPolicy) {
			later := time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)
			p.UpdatedAt = &later
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			other := policy
			tc.mutate(&other)
			if matchesRegistrationPolicyChange(other, "operator-a", change) {
				t.Fatal("different result admitted as original command")
			}
		})
	}
	for _, terms := range []string{"", " \t", "a\x00b", strings.Repeat("x", 4001), " " + strings.Repeat("x", 4000)} {
		if ValidRegistrationTerms(change.TermsVersion, terms) {
			t.Fatal("unrepresentable terms admitted")
		}
	}
	if validRegistrationRecord(1, true, change.TermsVersion, "operator-a", " bad ", now, true) ||
		validRegistrationRecord(1, true, change.TermsVersion, "operator-a", "bad\x01", now, true) ||
		validRegistrationRecord(1, true, change.TermsVersion, "operator-a", "", now, true) {
		t.Fatal("invalid immutable history admitted")
	}
}
