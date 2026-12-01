package storeavailability

import (
	"encoding/json"
	"math"
	"testing"
)

func TestDistanceBandsRejectInvalidTariffs(t *testing.T) {
	for _, tc := range []struct{ name, raw string }{
		{"null", "null"},
		{"empty", "[]"},
		{"object", "{}"},
		{"missing open bound", "[{\"ratePerKmMinor\":100}]"},
		{"missing rate", "[{\"upToMeters\":null}]"},
		{"null rate", "[{\"upToMeters\":null,\"ratePerKmMinor\":null}]"},
		{"zero rate", "[{\"upToMeters\":null,\"ratePerKmMinor\":0}]"},
		{"negative rate", "[{\"upToMeters\":null,\"ratePerKmMinor\":-1}]"},
		{"rate too high", "[{\"upToMeters\":null,\"ratePerKmMinor\":100000001}]"},
		{"noninteger rate", "[{\"upToMeters\":null,\"ratePerKmMinor\":1.5}]"},
		{"quoted rate", "[{\"upToMeters\":null,\"ratePerKmMinor\":\"1\"}]"},
		{"unknown field", "[{\"upToMeters\":null,\"ratePerKmMinor\":1,\"extra\":true}]"},
		{"duplicate rate", "[{\"upToMeters\":null,\"ratePerKmMinor\":1,\"ratePerKmMinor\":2}]"},
		{"duplicate bound", "[{\"upToMeters\":100,\"upToMeters\":null,\"ratePerKmMinor\":1}]"},
		{"wrong case", "[{\"UpToMeters\":null,\"ratePerKmMinor\":1}]"},
		{"finite last", "[{\"upToMeters\":100,\"ratePerKmMinor\":1}]"},
		{"early open", "[{\"upToMeters\":null,\"ratePerKmMinor\":1},{\"upToMeters\":null,\"ratePerKmMinor\":1}]"},
		{"zero bound", "[{\"upToMeters\":0,\"ratePerKmMinor\":1},{\"upToMeters\":null,\"ratePerKmMinor\":1}]"},
		{"bound too high", "[{\"upToMeters\":500001,\"ratePerKmMinor\":1},{\"upToMeters\":null,\"ratePerKmMinor\":1}]"},
		{"duplicate finite bound", "[{\"upToMeters\":10,\"ratePerKmMinor\":1},{\"upToMeters\":10,\"ratePerKmMinor\":2},{\"upToMeters\":null,\"ratePerKmMinor\":3}]"},
		{"decreasing bound", "[{\"upToMeters\":10,\"ratePerKmMinor\":1},{\"upToMeters\":5,\"ratePerKmMinor\":2},{\"upToMeters\":null,\"ratePerKmMinor\":3}]"},
		{"invalid trailing JSON", "[{\"upToMeters\":null,\"ratePerKmMinor\":1}] true"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if bands, ok := DecodeDistanceBands([]byte(tc.raw)); ok || bands != nil {
				t.Fatalf("invalid tariff admitted: %+v", bands)
			}
			if fee, ok := DistanceBandFee(1, []byte(tc.raw)); ok || fee != "" {
				t.Fatalf("invalid tariff returned fee %q", fee)
			}
		})
	}
}

func TestDistanceBandsDecodeCanonicalTariff(t *testing.T) {
	raw := []byte(`[{"upToMeters":1000,"ratePerKmMinor":300},{"upToMeters":500000,"ratePerKmMinor":200},{"upToMeters":null,"ratePerKmMinor":100000000}]`)
	got, ok := DecodeDistanceBands(raw)
	if !ok || len(got) != 3 {
		t.Fatalf("valid tariff rejected: %+v", got)
	}
	if got[0].UpToMeters == nil || *got[0].UpToMeters != 1000 || got[0].RatePerKmMinor != 300 ||
		got[1].UpToMeters == nil || *got[1].UpToMeters != 500000 || got[1].RatePerKmMinor != 200 ||
		got[2].UpToMeters != nil || got[2].RatePerKmMinor != 100000000 {
		t.Fatalf("tariff changed during decoding: %+v", got)
	}
}

func TestDistanceBandFeeCumulativeAndExact(t *testing.T) {
	const tariff = `[{"upToMeters":2000,"ratePerKmMinor":300},{"upToMeters":null,"ratePerKmMinor":200}]`
	for _, tc := range []struct {
		name, raw string
		distance  int64
		want      string
		valid     bool
	}{
		{"zero", tariff, 0, "0", true},
		{"before boundary", tariff, 1999, "600", true},
		{"exact boundary", tariff, 2000, "600", true},
		{"after boundary", tariff, 2001, "601", true},
		{"cumulative", tariff, 3500, "900", true},
		{"round once", `[{"upToMeters":1,"ratePerKmMinor":1},{"upToMeters":null,"ratePerKmMinor":1}]`, 2, "1", true},
		{"maximum exact", `[{"upToMeters":null,"ratePerKmMinor":100000000}]`, math.MaxInt32, "214748364700000", true},
		{"negative distance", tariff, -1, "", false},
		{"over distance bound", tariff, int64(math.MaxInt32) + 1, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := DistanceBandFee(tc.distance, []byte(tc.raw))
			if got != tc.want || ok != tc.valid {
				t.Fatalf("got %q/%v, want %q/%v", got, ok, tc.want, tc.valid)
			}
		})
	}
}

func TestDistanceBandsTierCount(t *testing.T) {
	for _, tc := range []struct {
		name  string
		count int
		valid bool
	}{
		{"maximum", 30, true},
		{"over maximum", 31, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bands := make([]DistanceBand, tc.count)
			for i := range bands {
				bands[i].RatePerKmMinor = 1
				if i < len(bands)-1 {
					bound := int64(i + 1)
					bands[i].UpToMeters = &bound
				}
			}
			raw, err := json.Marshal(bands)
			if err != nil {
				t.Fatal(err)
			}
			got, ok := DecodeDistanceBands(raw)
			if ok != tc.valid {
				t.Fatalf("tier count %d: accepted=%v; want %v", tc.count, ok, tc.valid)
			}
			if tc.valid && (len(got) != tc.count || got[len(got)-1].UpToMeters != nil) {
				t.Fatalf("valid tier count changed: %+v", got)
			}
			if !tc.valid && got != nil {
				t.Fatalf("invalid tariff returned partial tiers: %+v", got)
			}
		})
	}
}
