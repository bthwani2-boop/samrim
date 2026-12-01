package discovery

import (
	"encoding/json"
	"testing"
)

func TestOwnerBackedOfferEstimate(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	const route = "/v1/public/stores/market-sanaa/offers/of-flour/estimate"
	read := func(path string, status int, target any) {
		t.Helper()
		readDiscoveryJSON(t, server, path, status, target)
	}
	const detail = "/v1/public/stores/market-sanaa/offers/of-flour"
	var current publicOffer
	read(detail, 200, &current)
	if current.ID != "of-flour" || current.StoreID != "market-sanaa" || current.PriceYER != 1200 || !current.Available {
		t.Fatalf("wrong public Offer: %+v", current)
	}
	for _, path := range []string{
		"/v1/public/stores/direct-sanaa/offers/of-flour",
		"/v1/public/stores/market-sanaa/offers/of-draft",
		"/v1/public/stores/market-sanaa/offers/of-empty",
	} {
		var hidden map[string]string
		read(path, 404, &hidden)
		if len(hidden) != 1 || hidden["error"] != "NOT_FOUND" {
			t.Fatalf("hidden Offer exposed: %v", hidden)
		}
	}
	var invalid map[string]string
	read(detail+"?quantity=1", 400, &invalid)
	var got offerEstimate
	read(route+"?quantity=2", 200, &got)
	if want := (offerEstimate{"market-sanaa", "of-flour", "v-p-flour", 2, "1200", "2400"}); got != want {
		t.Fatalf("wrong current DSH estimate: %+v", got)
	}
	for _, tc := range []struct {
		path   string
		status int
		code   string
	}{
		{route + "?quantity=10", 409, "INSUFFICIENT_AVAILABLE_QUANTITY"},
		{route + "?quantity=0", 400, "INVALID_REQUEST"},
		{route + "?quantity=02", 400, "INVALID_REQUEST"},
		{route + "?quantity=2147483648", 400, "INVALID_REQUEST"},
		{route + "?quantity=2&quantity=3", 400, "INVALID_REQUEST"},
		{route + "?quantity=2&price=1", 400, "INVALID_REQUEST"},
		{"/v1/public/stores/direct-sanaa/offers/of-flour/estimate?quantity=1", 404, "NOT_FOUND"},
		{"/v1/public/stores/market-sanaa/offers/of-draft/estimate?quantity=1", 404, "NOT_FOUND"},
		{"/v1/public/stores/market-sanaa/offers/of-empty/estimate?quantity=1", 404, "NOT_FOUND"},
	} {
		var body map[string]string
		read(tc.path, tc.status, &body)
		if len(body) != 1 || body["error"] != tc.code {
			t.Fatalf("%s: unexpected response %v", tc.path, body)
		}
	}
	var stock int
	if err := owner.DB.QueryRowContext(t.Context(), "SELECT stock_units FROM "+owner.Schema+
		".offers WHERE id='of-flour'").Scan(&stock); err != nil || stock != 9 {
		t.Fatalf("estimate changed stock: %d %v", stock, err)
	}
	if _, err := owner.DB.ExecContext(t.Context(), "UPDATE "+owner.Schema+
		".offers SET price_yer=9223372036854775807,stock_units=2 WHERE id='of-flour'"); err != nil {
		t.Fatal(err)
	}
	read(route+"?quantity=2", 200, &got)
	if got.UnitYER != "9223372036854775807" || got.SubtotalYER != "18446744073709551614" {
		t.Fatalf("stale or rounded price: %+v", got)
	}
	var offers struct {
		Items []struct {
			ID       string          `json:"id"`
			PriceYER json.RawMessage `json:"priceYer"`
		} `json:"items"`
	}
	read("/v1/public/stores/market-sanaa/offers", 200, &offers)
	var listed json.RawMessage
	for _, item := range offers.Items {
		if item.ID == "of-flour" {
			listed = item.PriceYER
		}
	}
	if string(listed) != `"9223372036854775807"` {
		t.Fatalf("the same Offer price is not exact in the list: %s", listed)
	}
	var exact map[string]json.RawMessage
	read(detail, 200, &exact)
	if string(exact["priceYer"]) != string(listed) || len(exact) != 6 {
		t.Fatalf("detail differs from list or exposes extra data: %v", exact)
	}
	var unavailable map[string]string
	read(route+"?quantity=3", 409, &unavailable)
	if _, err := owner.DB.ExecContext(t.Context(), "UPDATE "+owner.Schema+
		".stores SET published=false WHERE id='market-sanaa'"); err != nil {
		t.Fatal(err)
	}
	var hidden map[string]string
	read(detail, 404, &hidden)
	read(route+"?quantity=1", 404, &hidden)
	if len(hidden) != 1 || hidden["error"] != "NOT_FOUND" {
		t.Fatalf("unpublished Store disclosed an estimate: %v", hidden)
	}
}
