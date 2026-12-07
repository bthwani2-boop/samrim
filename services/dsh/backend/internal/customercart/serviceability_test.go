package customercart

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"github.com/lib/pq"
)

func verifyServiceabilityOnRealPostgres(t *testing.T, ctx context.Context, db *sql.DB, schema string, h http.Handler, sessions *testfixture.CustomerSession) {
	t.Helper()
	const serviceAddressID = "addr-00000000000000000000000000000099"
	body, err := json.Marshal(testfixture.CustomerAddressInput())
	if err != nil {
		t.Fatal(err)
	}
	created := httptest.NewRecorder()
	h.ServeHTTP(created, testfixture.CustomerRequest("PUT", "/v1/addresses/"+serviceAddressID, "customer-a", body))
	if created.Code != http.StatusOK {
		t.Fatalf("create address: %d %s", created.Code, created.Body.String())
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	read := func(actor, path string, want int) DeliveryServiceability {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, testfixture.CustomerRequest("GET", path, actor, nil))
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("serviceability %d want %d: %s", w.Code, want, w.Body.String())
		}
		var result DeliveryServiceability
		if want == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if result.ActorID != actor || result.StoreID != "store-a" || result.AddressID != serviceAddressID {
				t.Fatalf("wrong context: %+v", result)
			}
			if result.Status == "UNAVAILABLE" && result.Evidence != nil {
				t.Fatal("unavailable read disclosed evidence")
			}
		}
		return result
	}
	path := "/v1/carts/store-a/serviceability?addressId=" + serviceAddressID
	status := func(actor, want string) DeliveryServiceability {
		t.Helper()
		v := read(actor, path, 200)
		if v.Status != want {
			t.Fatalf("got %s want %s", v.Status, want)
		}
		if want != "SERVICEABLE" && v.DistanceFee != nil {
			t.Fatalf("fee returned without geographic eligibility: %+v", v)
		}
		return v
	}
	exec("UPDATE " + schema + ".stores SET latitude=15.3,longitude=44.2 WHERE id='store-a'")
	status("customer-a", "UNAVAILABLE") // missing policy
	exec("INSERT INTO " + schema + ".service_city_delivery_policies(city_id,version,radius_metres) VALUES ('sanaa',1,30000)")
	v := status("customer-a", "SERVICEABLE")
	if v.Evidence == nil || v.Evidence.PolicyVersion != 1 || v.Evidence.AddressVersion != 1 || v.Evidence.StoreCityID != "sanaa" {
		t.Fatalf("missing version evidence: %+v", v)
	}
	if v.DistanceFee != nil {
		t.Fatal("returned a fee without a configured tariff")
	}

	// All geographic cases exercise the owner HTTP query against actual PostGIS,
	// not a separate Go distance calculator. Preserve the fixture's original
	// address and policy versions for the subsequent checkout proof.
	const metresToDegrees = 180 / (math.Pi * 6371008.8)
	for _, tc := range []struct {
		name                     string
		lat, lon, alat, alon     float64
		radius                   int64
		status                   string
		minDistance, maxDistance float64
	}{
		{"same point", 15.3, 44.2, 15.3, 44.2, 1, "SERVICEABLE", 0, 0},
		{"inside", 0, 0, 0, 1, 111196, "SERVICEABLE", 111195, 111196},
		{"outside before rounding", 0, 0, 0, 1, 111195, "UNSERVICEABLE", 111195, 111196},
		{"reverse", 0, 1, 0, 0, 111196, "SERVICEABLE", 111195, 111196},
		{"date line", 0, 179.999, 0, -179.999, 300, "SERVICEABLE", 222, 223},
		{"antipodal", 0, 0, 0, 180, 1, "UNSERVICEABLE", 20015114, 20015115},
		{"pole", 90, 0, 90, 180, 1, "SERVICEABLE", 0, 0.000001},
		{"inside 30km", 0, 0, 0, 29999.9999 * metresToDegrees, 30000, "SERVICEABLE", 29999.9998, 30000},
		{"outside 30km", 0, 0, 0, 30000.0001 * metresToDegrees, 30000, "UNSERVICEABLE", 30000, 30000.0002},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exec("UPDATE "+schema+".stores SET latitude=$1,longitude=$2 WHERE id='store-a'", tc.lat, tc.lon)
			exec("UPDATE "+schema+".customer_addresses SET latitude=$1,longitude=$2 WHERE actor_id='customer-a' AND id=$3", tc.alat, tc.alon, serviceAddressID)
			exec("UPDATE "+schema+".service_city_delivery_policies SET radius_metres=$1 WHERE city_id='sanaa'", tc.radius)
			got := status("customer-a", tc.status)
			if got.Evidence == nil || got.Evidence.RadiusMetres != tc.radius || got.Evidence.PolicyVersion != 1 || got.Evidence.AddressVersion != 1 {
				t.Fatalf("missing owner evidence: %+v", got)
			}
			distance := got.Evidence.DistanceMetres
			if math.IsNaN(distance) || math.IsInf(distance, 0) || distance < tc.minDistance || distance > tc.maxDistance {
				t.Fatalf("distance %v outside [%v,%v]", distance, tc.minDistance, tc.maxDistance)
			}
		})
	}
	exec("UPDATE " + schema + ".stores SET latitude=0,longitude=0 WHERE id='store-a'")
	exec("UPDATE "+schema+".customer_addresses SET latitude=0,longitude=$1 WHERE actor_id='customer-a' AND id=$2", 2500*metresToDegrees, serviceAddressID)
	exec("UPDATE "+schema+".service_city_delivery_policies SET radius_metres=30000,distance_bands=$1::jsonb WHERE city_id='sanaa'",
		`[{"upToMeters":1000,"ratePerKmMinor":100},{"upToMeters":null,"ratePerKmMinor":200}]`)
	priced := status("customer-a", "SERVICEABLE")
	if priced.DistanceFee == nil || *priced.DistanceFee != (DistanceFeeEstimate{PolicyVersion: 1, DistanceMetres: 2500, FeeYER: "400"}) {
		t.Fatalf("incorrect owner fee: %+v", priced.DistanceFee)
	}
	status("customer-b", "UNAVAILABLE")
	exec("UPDATE " + schema + ".service_city_delivery_policies SET radius_metres=1000 WHERE city_id='sanaa'")
	status("customer-a", "UNSERVICEABLE")
	exec("UPDATE " + schema + ".stores SET latitude=15.3,longitude=44.2 WHERE id='store-a'")
	exec("UPDATE "+schema+".customer_addresses SET latitude=15.3,longitude=44.2 WHERE actor_id='customer-a' AND id=$1", serviceAddressID)
	exec("UPDATE " + schema + ".service_city_delivery_policies SET radius_metres=30000,distance_bands=NULL WHERE city_id='sanaa'")

	// Invalid canonical coordinates and radii cannot enter the database. Require
	// the actual owner CHECK violation, not a successful but normalized point.
	for _, query := range []string{
		"UPDATE " + schema + ".stores SET latitude=91 WHERE id='store-a'",
		"UPDATE " + schema + ".stores SET longitude=181 WHERE id='store-a'",
		"UPDATE " + schema + ".stores SET latitude='NaN'::double precision WHERE id='store-a'",
		"UPDATE " + schema + ".stores SET longitude='Infinity'::double precision WHERE id='store-a'",
		"UPDATE " + schema + ".customer_addresses SET latitude=-91 WHERE actor_id='customer-a' AND id='" + serviceAddressID + "'",
		"UPDATE " + schema + ".customer_addresses SET longitude=-181 WHERE actor_id='customer-a' AND id='" + serviceAddressID + "'",
		"UPDATE " + schema + ".customer_addresses SET latitude='NaN'::double precision WHERE actor_id='customer-a' AND id='" + serviceAddressID + "'",
		"UPDATE " + schema + ".customer_addresses SET longitude='-Infinity'::double precision WHERE actor_id='customer-a' AND id='" + serviceAddressID + "'",
		"UPDATE " + schema + ".service_city_delivery_policies SET radius_metres=0 WHERE city_id='sanaa'",
		"UPDATE " + schema + ".service_city_delivery_policies SET radius_metres=-1 WHERE city_id='sanaa'",
	} {
		_, err := db.ExecContext(ctx, query)
		var pgErr *pq.Error
		if !errors.As(err, &pgErr) || pgErr.Code != "23514" {
			t.Fatalf("expected canonical constraint rejection: %s: %v", query, err)
		}
	}
	status("customer-a", "SERVICEABLE")
	status("customer-b", "UNAVAILABLE")
	read("merchant-a", path, 403)
	read("", path, 401)
	read("customer-a", path+"&addressId="+serviceAddressID, 400)
	read("customer-a", path+"&actorId=customer-b", 400)
	exec("UPDATE "+schema+".customer_addresses SET latitude=16.3,version=version+1 WHERE actor_id='customer-a' AND id=$1", serviceAddressID)
	v = status("customer-a", "UNSERVICEABLE")
	if v.Evidence == nil || v.Evidence.AddressVersion != 2 || v.Evidence.DistanceMetres <= 30000 {
		t.Fatal("stale or wrong evidence")
	}
	exec("UPDATE " + schema + ".service_city_delivery_policies SET radius_metres=120000,version=2 WHERE city_id='sanaa'")
	v = status("customer-a", "SERVICEABLE")
	if v.Evidence.PolicyVersion != 2 {
		t.Fatal("stale policy")
	}
	exec("INSERT INTO " + schema + ".service_cities(id,active) VALUES ('aden',true)")
	exec("UPDATE "+schema+".customer_addresses SET city_id='aden' WHERE actor_id='customer-a' AND id=$1", serviceAddressID)
	status("customer-a", "UNSERVICEABLE")
	exec("UPDATE " + schema + ".service_cities SET active=false WHERE id='aden'")
	status("customer-a", "UNAVAILABLE")
	exec("UPDATE "+schema+".customer_addresses SET city_id='sanaa' WHERE actor_id='customer-a' AND id=$1", serviceAddressID)
	for _, gate := range []struct{ name, disable, restore string }{
		{"publication", ".stores SET published=false WHERE id='store-a'", ".stores SET published=true WHERE id='store-a'"},
		{"city", ".service_cities SET active=false WHERE id='sanaa'", ".service_cities SET active=true WHERE id='sanaa'"},
		{"vertical", ".verticals SET active=false WHERE id='grocery'", ".verticals SET active=true WHERE id='grocery'"},
	} {
		exec("UPDATE " + schema + gate.disable)
		if got := status("customer-a", "UNAVAILABLE"); got.Evidence != nil || got.DistanceFee != nil {
			t.Fatalf("%s: hidden Store leaked geographic evidence: %+v", gate.name, got)
		}
		exec("UPDATE " + schema + gate.restore)
		if got := status("customer-a", "SERVICEABLE"); got.Evidence == nil {
			t.Fatalf("%s: restored Store lost eligibility evidence", gate.name)
		}
	}
	exec("UPDATE " + schema + ".stores SET latitude=NULL,longitude=NULL WHERE id='store-a'")
	status("customer-a", "UNAVAILABLE")
	sessions.SetRevoked(true)
	read("customer-a", path, 401)
	sessions.SetRevoked(false)
}
