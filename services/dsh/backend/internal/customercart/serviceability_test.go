package customercart

import (
	"math"
	"testing"
)

func TestDeliveryDistanceAndPolicy(t *testing.T) {
	for _, tc := range []struct {
		name, storeCity, addressCity string
		lat, lon, alat, alon         float64
		radius                       int64
		status                       string
		minDistance, maxDistance     float64
	}{
		{"same point", "sanaa", "sanaa", 15.3, 44.2, 15.3, 44.2, 1, "SERVICEABLE", 0, 0},
		{"foreign city", "sanaa", "aden", 15.3, 44.2, 15.3, 44.2, 1, "UNSERVICEABLE", 0, 0},
		{"inside", "sanaa", "sanaa", 0, 0, 0, 1, 111196, "SERVICEABLE", 111195, 111196},
		{"outside before rounding", "sanaa", "sanaa", 0, 0, 0, 1, 111195, "UNSERVICEABLE", 111195, 111196},
		{"reverse", "sanaa", "sanaa", 0, 1, 0, 0, 111196, "SERVICEABLE", 111195, 111196},
		{"date line", "sanaa", "sanaa", 0, 179.999, 0, -179.999, 300, "SERVICEABLE", 222, 223},
		{"antipodal", "sanaa", "sanaa", 0, 0, 0, 180, 1, "UNSERVICEABLE", 20015114, 20015115},
		{"pole", "sanaa", "sanaa", 90, 0, 90, 180, 1, "SERVICEABLE", 0, 0.000001},
		{"missing store city", "", "sanaa", 0, 0, 0, 0, 1, "UNAVAILABLE", 0, 0},
		{"missing address city", "sanaa", "", 0, 0, 0, 0, 1, "UNAVAILABLE", 0, 0},
		{"missing policy", "sanaa", "sanaa", 0, 0, 0, 0, 0, "UNAVAILABLE", 0, 0},
		{"negative radius", "sanaa", "sanaa", 0, 0, 0, 0, -1, "UNAVAILABLE", 0, 0},
		{"store latitude", "sanaa", "sanaa", 91, 0, 0, 0, 1, "UNAVAILABLE", 0, 0},
		{"address latitude", "sanaa", "sanaa", 0, 0, -91, 0, 1, "UNAVAILABLE", 0, 0},
		{"store longitude", "sanaa", "sanaa", 0, 181, 0, 0, 1, "UNAVAILABLE", 0, 0},
		{"address longitude", "sanaa", "sanaa", 0, 0, 0, -181, 1, "UNAVAILABLE", 0, 0},
		{"nan latitude", "sanaa", "sanaa", math.NaN(), 0, 0, 0, 1, "UNAVAILABLE", 0, 0},
		{"infinite longitude", "sanaa", "sanaa", 0, math.Inf(1), 0, 0, 1, "UNAVAILABLE", 0, 0},
		{"nan address latitude", "sanaa", "sanaa", 0, 0, math.NaN(), 0, 1, "UNAVAILABLE", 0, 0},
		{"negative infinite address longitude", "sanaa", "sanaa", 0, 0, 0, math.Inf(-1), 1, "UNAVAILABLE", 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			status, distance := evaluateDeliveryDistance(tc.storeCity, tc.addressCity, tc.lat, tc.lon, tc.alat, tc.alon, tc.radius)
			if status != tc.status || math.IsNaN(distance) || math.IsInf(distance, 0) || distance < tc.minDistance || distance > tc.maxDistance {
				t.Fatalf("status=%s distance=%v; want %s within [%v,%v]", status, distance, tc.status, tc.minDistance, tc.maxDistance)
			}
		})
	}
}
