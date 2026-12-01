package customercart

import (
	"math"
	"testing"
)

const testDistanceTariff = `[{"upToMeters":null,"ratePerKmMinor":300}]`

func validFeeEvidence() DeliveryServiceability {
	return DeliveryServiceability{
		Status: "SERVICEABLE",
		Evidence: &DeliveryEvidence{
			StoreCityID: "sanaa", AddressCityID: "sanaa",
			PolicyVersion: 7, RadiusMetres: 30000, DistanceMetres: 1000,
		},
	}
}

func TestDistanceFeeRequiresEligibleOwnerEvidence(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*DeliveryServiceability)
	}{
		{"unknown status", func(s *DeliveryServiceability) { s.Status = "" }},
		{"unavailable", func(s *DeliveryServiceability) { s.Status = "UNAVAILABLE" }},
		{"unserviceable", func(s *DeliveryServiceability) { s.Status = "UNSERVICEABLE" }},
		{"no evidence", func(s *DeliveryServiceability) { s.Evidence = nil }},
		{"empty store city", func(s *DeliveryServiceability) { s.Evidence.StoreCityID = "" }},
		{"foreign city", func(s *DeliveryServiceability) { s.Evidence.AddressCityID = "aden" }},
		{"empty address city", func(s *DeliveryServiceability) { s.Evidence.AddressCityID = "" }},
		{"zero version", func(s *DeliveryServiceability) { s.Evidence.PolicyVersion = 0 }},
		{"unsafe version", func(s *DeliveryServiceability) { s.Evidence.PolicyVersion = 9007199254740992 }},
		{"zero radius", func(s *DeliveryServiceability) { s.Evidence.RadiusMetres = 0 }},
		{"unsafe radius", func(s *DeliveryServiceability) { s.Evidence.RadiusMetres = int64(math.MaxInt32) + 1 }},
		{"negative distance", func(s *DeliveryServiceability) { s.Evidence.DistanceMetres = -0.1 }},
		{"not a number", func(s *DeliveryServiceability) { s.Evidence.DistanceMetres = math.NaN() }},
		{"positive infinity", func(s *DeliveryServiceability) { s.Evidence.DistanceMetres = math.Inf(1) }},
		{"negative infinity", func(s *DeliveryServiceability) { s.Evidence.DistanceMetres = math.Inf(-1) }},
		{"outside radius before rounding", func(s *DeliveryServiceability) { s.Evidence.DistanceMetres = 30000.00001 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := validFeeEvidence()
			tc.change(&input)
			if got := estimateDistanceFee(input, []byte(testDistanceTariff)); got != nil {
				t.Fatalf("ineligible evidence priced: %+v", got)
			}
		})
	}
}

func TestDistanceFeePreservesVersionAndDistance(t *testing.T) {
	for _, tc := range []struct {
		name, tariff, fee       string
		distance                float64
		radius, version, metres int64
	}{
		{"zero", testDistanceTariff, "0", 0, 30000, 7, 0},
		{"below half metre", testDistanceTariff, "0", 0.49, 30000, 7, 0},
		{"half metre", testDistanceTariff, "1", 0.5, 30000, 7, 1},
		{"exact radius", testDistanceTariff, "9000", 30000, 30000, 7, 30000},
		{"cumulative tiers", `[{"upToMeters":2000,"ratePerKmMinor":300},{"upToMeters":null,"ratePerKmMinor":200}]`, "601", 2001, 30000, 7, 2001},
		{"maximum owner bounds", testDistanceTariff, "644245095", float64(math.MaxInt32), math.MaxInt32, 9007199254740991, math.MaxInt32},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := validFeeEvidence()
			input.Evidence.DistanceMetres = tc.distance
			input.Evidence.RadiusMetres = tc.radius
			input.Evidence.PolicyVersion = tc.version
			got := estimateDistanceFee(input, []byte(tc.tariff))
			if got == nil || got.PolicyVersion != tc.version || got.DistanceMetres != tc.metres || got.FeeYER != tc.fee {
				t.Fatalf("unexpected fee evidence: %+v; want version=%d metres=%d fee=%s", got, tc.version, tc.metres, tc.fee)
			}
		})
	}
}

func TestDistanceFeeNeverDefaultsMissingTariff(t *testing.T) {
	input := validFeeEvidence()
	for _, raw := range []string{"", "null", "[]", `[{"ratePerKmMinor":300}]`, `[{"upToMeters":null,"ratePerKmMinor":0}]`} {
		if got := estimateDistanceFee(input, []byte(raw)); got != nil {
			t.Fatalf("invalid tariff returned fee: %+v", got)
		}
	}
}
