package policies

import (
	"strings"
	"testing"
	"time"
)

func TestPolicyReasonStorageDomain(t *testing.T) {
	for _, tc := range []struct {
		reason           string
		ordinary, strict bool
	}{
		{"review", true, true},
		{"\u0085review\t", true, true},
		{"\x00", false, false},
		{"review\x00reason", false, false},
		{"review\nreason", true, false},
		{"\u0085 \t", false, false},
		{strings.Repeat("😀", 300), true, true},
		{strings.Repeat("😀", 301), false, false},
		{string([]byte{0xff}), false, false},
	} {
		change := CityPolicyChange{CityID: "city-a", OperationID: "operation-1", ExpectedVersion: 1, MaxPauseSeconds: 30, MaxPreparationMinutes: 30, Reason: tc.reason}
		if got := validCityPolicyChange(change); got != tc.ordinary {
			t.Errorf("operational %q got %v want %v", tc.reason, got, tc.ordinary)
		}
		if got := validDeliveryPolicyChange("city-a", "operation-1", 1, 1000, []DistanceBand{{RatePerKmMinor: 1}}, tc.reason); got != tc.ordinary {
			t.Errorf("delivery %q got %v want %v", tc.reason, got, tc.ordinary)
		}
		if _, _, got := admitFulfillmentChange("operator-a", "city-a", "DIRECT", "operation-1", 1, []string{}, tc.reason); got != tc.strict {
			t.Errorf("fulfillment %q got %v want %v", tc.reason, got, tc.strict)
		}
		change2 := StoreRegistrationPolicyChange{CityID: "city-a", Relation: "DIRECT", OperationID: "operation-1", ExpectedVersion: 1, Enabled: true, TermsVersion: "terms-1", TermsText: "terms", Reason: tc.reason}
		if got := validStoreRegistrationPolicyChange(change2); got != tc.strict {
			t.Errorf("registration %q got %v want %v", tc.reason, got, tc.strict)
		}
		normalized := strings.TrimSpace(tc.reason)
		projection := CityPolicy{CityID: "city-a", Version: 2, MaxPauseSeconds: 30, MaxPreparationMinutes: 30, ChangedByActor: "operator-a", ChangeReason: normalized, UpdatedAt: time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)}
		if len([]rune(tc.reason)) <= 300 {
			if got := validCityPolicyProjection(projection, "city-a"); got != tc.ordinary {
				t.Errorf("projection %q got %v want %v", tc.reason, got, tc.ordinary)
			}
		}
	}
}
