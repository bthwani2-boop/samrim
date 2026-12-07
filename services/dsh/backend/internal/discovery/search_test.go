package discovery

import (
	"crypto/sha256"
	"fmt"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	"github.com/lib/pq"
)

func TestPublicDirectorySearchAdmission(t *testing.T) {
	for _, tc := range []struct {
		suffix string
		code   int
	}{
		{"/offer-a", 503}, {"/offer-a?quantity=1", 400}, {"/offer-a?", 400},
		{"/offer-a/", 404}, {"/%6ffer-a", 404}, {"/OFFER", 404},
	} {
		w := httptest.NewRecorder()
		(&Server{}).ServeHTTP(w, httptest.NewRequest("GET", "/v1/public/stores/store-a/offers"+tc.suffix, nil))
		if w.Code != tc.code {
			t.Fatalf("Offer route %s: got %d want %d", tc.suffix, w.Code, tc.code)
		}
	}
	for _, tc := range []struct {
		path string
		code int
	}{
		{"/v1/public/offers?city_id=sanaa", 503},
		{"/v1/public/offers?city_id=sanaa&vertical_id=grocery&q=flour", 503},
		{"/v1/public/offers", 400},
		{"/v1/public/offers?city_id=sanaa&city_id=aden", 400},
		{"/v1/public/offers?city_id=sanaa&vertical_id=FOOD", 400},
		{"/v1/public/offers?city_id=sanaa&store_id=direct-sanaa", 400},
		{"/v1/public/offers?city_id=sanaa&limit=51", 400},
		{"/v1/public/offers?city_id=sanaa&cursor=bad", 400},
		{"/v1/public/offers/?city_id=sanaa", 404},
	} {
		w := httptest.NewRecorder()
		(&Server{}).ServeHTTP(w, httptest.NewRequest("GET", tc.path, nil))
		if w.Code != tc.code {
			t.Fatalf("marketplace search %s: got %d want %d", tc.path, w.Code, tc.code)
		}
	}
	const stores = "/v1/public/stores?city_id=sanaa"
	const offers = "/v1/public/stores/store-a/offers"
	for _, route := range []string{stores, offers} {
		sep := "?"
		if strings.Contains(route, "?") {
			sep = "&"
		}
		for _, raw := range []string{"q=a&q=b", "q=" + strings.Repeat("a", 81), "q=+" + strings.Repeat("a", 80), "q=" + strings.Repeat("+", 81), "q=%00", "q=%FF", "q=%ZZ"} {
			w := httptest.NewRecorder()
			(&Server{}).ServeHTTP(w, httptest.NewRequest("GET", route+sep+raw, nil))
			if w.Code != 400 || !strings.Contains(w.Body.String(), "INVALID_SEARCH") {
				t.Fatalf("bad search %q: %d %s", raw, w.Code, w.Body.String())
			}
		}
	}
	for _, raw := range []string{"vertical_id=", "vertical_id=a&vertical_id=b", "vertical_id=../grocery", "vertical_id=%00", "vertical_id=FOOD", "vertical_id=" + strings.Repeat("x", 65)} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest("GET", stores+"&"+raw, nil)
		if _, ok := publicVertical(r.URL.Query()); ok {
			t.Fatalf("unsafe vertical accepted: %q", raw)
		}
		(&Server{}).ServeHTTP(w, r)
		if w.Code != 400 || !strings.Contains(w.Body.String(), "INVALID_VERTICAL") {
			t.Fatalf("bad vertical %q: %d %s", raw, w.Code, w.Body.String())
		}
	}
	for _, path := range []string{"/v1/public/verticals", "/v1/public/verticals?city_id=../sanaa", "/v1/public/verticals?city_id=Sanaa", "/v1/public/verticals?city_id=sanaa&limit=0", "/v1/public/verticals?city_id=sanaa&limit=51", "/v1/public/verticals?city_id=sanaa&internal=1", "/v1/public/verticals?city_id=sanaa&q=private", "/v1/public/verticals?city_id=sanaa&city_id=aden"} {
		w := httptest.NewRecorder()
		(&Server{}).ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 400 {
			t.Fatalf("bad vertical directory %q: %d", path, w.Code)
		}
	}
}

func TestPublicSearchScopeAndCompatibility(t *testing.T) {
	for _, tc := range []struct{ kind, scope, route string }{
		{"stores", "sanaa", "/v1/public/stores?city_id=sanaa&"},
		{"offers", "store-a", "/v1/public/stores/store-a/offers?"},
	} {
		for _, query := range []string{"\u0645\u062a\u062c\u0631", "\u062f\u0642\u064a\u0642", "%_", "' OR true --", strings.Repeat("\U0001f600", 76)} {
			r := httptest.NewRequest("GET", tc.route+"q="+url.QueryEscape("  "+query+"  "), nil)
			got, scope, ok := publicSearch(r.URL.Query(), tc.scope)
			if !ok || got != query {
				t.Fatalf("%s search %q: %q %v", tc.kind, query, got, ok)
			}
			cursor := makeCursor(pageCursor{Kind: tc.kind, Scope: scope, After: "entry-a", Revision: 4})
			if len(cursor) > 512 {
				t.Fatal("search cursor exceeded wire contract")
			}
			if _, err := resolveCursorForTest(cursor, tc.kind, scope, 4); err != nil {
				t.Fatal(err)
			}
			for _, other := range []string{tc.scope, "other", "other" + strings.TrimPrefix(scope, tc.scope)} {
				if _, err := resolveCursorForTest(cursor, tc.kind, other, 4); err != errInvalid {
					t.Fatalf("cross-scope cursor: %v", err)
				}
			}
			if _, err := resolveCursorForTest(cursor, tc.kind, scope, 5); err != errStale {
				t.Fatalf("stale search cursor: %v", err)
			}
		}
		legacy := makeCursor(pageCursor{Kind: tc.kind, Scope: tc.scope, After: "entry-a", Revision: 4})
		for _, q := range []string{"", "q=", "q=+++"} {
			got, scope, ok := publicSearch(httptest.NewRequest("GET", tc.route+q, nil).URL.Query(), tc.scope)
			if !ok || got != "" || scope != tc.scope {
				t.Fatal("blank query changed scope")
			}
			if _, err := resolveCursorForTest(legacy, tc.kind, scope, 4); err != nil {
				t.Fatal(err)
			}
		}
	}
	text, _, ok := publicSearch(httptest.NewRequest("GET", "/v1/public/stores/store-a/offers?q="+url.QueryEscape(strings.Repeat("\U0001f600", 80)), nil).URL.Query(), "store-a")
	if !ok || text != strings.Repeat("\U0001f600", 80) {
		t.Fatal("80-scalar boundary rejected")
	}
	for _, raw := range []string{"", "vertical_id=grocery"} {
		r := httptest.NewRequest("GET", "/v1/public/stores?city_id=sanaa&"+raw, nil)
		vertical, ok := publicVertical(r.URL.Query())
		if !ok {
			t.Fatal("valid vertical rejected")
		}
		scope := scopedStoreCursor("sanaa", vertical)
		cursor := makeCursor(pageCursor{Kind: "stores", Scope: scope, After: "store-a", Revision: 1})
		if _, err := resolveCursorForTest(cursor, "stores", scope, 1); err != nil {
			t.Fatal(err)
		}
		if vertical != "" {
			if _, err := resolveCursorForTest(cursor, "stores", "sanaa", 1); err != errInvalid {
				t.Fatal("filtered cursor crossed scope")
			}
		} else if scope != "sanaa" {
			t.Fatal("unfiltered cursor compatibility changed")
		}
	}
}

func TestOwnerBackedPublicVerticalDirectory(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	const path = "/v1/public/verticals?city_id=sanaa"
	var initial page[publicVerticalSummary]
	readDiscoveryJSON(t, server, path, 200, &initial)
	if len(initial.Items) != 1 || initial.Items[0] != (publicVerticalSummary{ID: "grocery", StoreCount: 2}) {
		t.Fatalf("incorrect vertical counts: %+v", initial)
	}
	tx, err := owner.DB.BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(t.Context(), "INSERT INTO "+pq.QuoteIdentifier(owner.Schema)+".verticals(id,active) VALUES('test-vertical-directory',true)"); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.ExecContext(t.Context(), "UPDATE "+pq.QuoteIdentifier(owner.Schema)+".stores SET vertical_id='test-vertical-directory' WHERE id='market-sanaa-paused'"); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	var first, second page[publicVerticalSummary]
	readDiscoveryJSON(t, server, path+"&limit=1", 200, &first)
	if len(first.Items) != 1 || first.Items[0] != (publicVerticalSummary{ID: "grocery", StoreCount: 1}) || first.NextCursor == "" {
		t.Fatalf("wrong first page: %+v", first)
	}
	cursor := url.QueryEscape(first.NextCursor)
	readDiscoveryJSON(t, server, path+"&limit=1&cursor="+cursor, 200, &second)
	if len(second.Items) != 1 || second.Items[0] != (publicVerticalSummary{ID: "test-vertical-directory", StoreCount: 1}) || second.NextCursor != "" || first.Revision != second.Revision {
		t.Fatalf("wrong continuation: %+v", second)
	}
	for _, path := range []string{"/v1/public/verticals?city_id=aden&cursor=" + cursor, "/v1/public/stores?city_id=sanaa&cursor=" + cursor} {
		var denied map[string]string
		readDiscoveryJSON(t, server, path, 400, &denied)
		if denied["error"] != "INVALID_CURSOR" {
			t.Fatalf("cross directory cursor: %v", denied)
		}
	}
}

func TestOwnerBackedVerticalFilter(t *testing.T) {
	_, server := seededDiscoveryFixture(t)
	const path = "/v1/public/stores?city_id=sanaa"
	for _, tc := range []struct {
		filter string
		count  int
	}{{"", 2}, {"grocery", 2}, {"pharmacy", 0}, {"disabled-vertical", 0}} {
		target := path
		if tc.filter != "" {
			target += "&vertical_id=" + tc.filter
		}
		var got page[publicStore]
		readDiscoveryJSON(t, server, target, 200, &got)
		if len(got.Items) != tc.count {
			t.Fatalf("filter %q: %+v", tc.filter, got)
		}
		for _, item := range got.Items {
			if tc.filter != "" && item.VerticalID != tc.filter {
				t.Fatal("cross vertical Store")
			}
		}
	}
	var unfiltered, filtered, next page[publicStore]
	readDiscoveryJSON(t, server, path+"&limit=1", 200, &unfiltered)
	readDiscoveryJSON(t, server, path+"&limit=1&vertical_id=grocery", 200, &filtered)
	if unfiltered.NextCursor == "" || filtered.NextCursor == "" {
		t.Fatal("missing category cursor")
	}
	for _, target := range []string{path + "&vertical_id=grocery&cursor=" + url.QueryEscape(unfiltered.NextCursor), path + "&cursor=" + url.QueryEscape(filtered.NextCursor)} {
		var denied map[string]string
		readDiscoveryJSON(t, server, target, 400, &denied)
		if denied["error"] != "INVALID_CURSOR" {
			t.Fatalf("cross filter cursor: %v", denied)
		}
	}
	readDiscoveryJSON(t, server, path+"&limit=1&vertical_id=grocery&cursor="+url.QueryEscape(filtered.NextCursor), 200, &next)
	if len(next.Items) != 1 || next.Items[0].ID != "market-sanaa-paused" || next.NextCursor != "" {
		t.Fatalf("wrong category continuation: %+v", next)
	}
}

func TestOwnerBackedStoreSearch(t *testing.T) {
	owner, plain := seededDiscoveryFixture(t)
	scheduled := httptest.NewServer(&Server{Owner: owner, StoreAvailabilityEnabled: true})
	t.Cleanup(scheduled.Close)
	const path = "/v1/public/stores?city_id=sanaa"
	for _, server := range []*httptest.Server{plain, scheduled} {
		for _, tc := range []struct {
			query string
			count int
		}{{"\u0645\u062a\u062c\u0631", 2}, {" \u0623 ", 1}, {"\u0645\u064e\u062a\u0652\u0640\u062c\u064e\u0631 \u0625", 1}, {"\u0645\u062a\u062c\u0631 \u0627\u0654", 1}, {"\u0645\u062a\u062c\u0631 \u0671", 1}, {"\u0640\u064e", 0}, {"\u0645\u064f\u0628\u0627\u0634\u0631", 0}, {"\u0645\u0628\u0627\u0634\u0631", 0}, {"\u0645\u0633\u0648\u062f\u0629", 0}, {"\u0639\u062f\u0646", 0}, {"\u063a\u064a\u0631 \u0645\u0633\u0645\u0648\u062d", 0}, {"%", 0}, {"_", 0}, {"' OR true --", 0}} {
			var got page[publicStore]
			readDiscoveryJSON(t, server, path+"&q="+url.QueryEscape(tc.query), 200, &got)
			if len(got.Items) != tc.count {
				t.Fatalf("search %q: %+v", tc.query, got)
			}
		}
	}
	target := path + "&limit=1&q=" + url.QueryEscape("\u0645\u062a\u062c\u0631")
	var first, second page[publicStore]
	readDiscoveryJSON(t, scheduled, target, 200, &first)
	if len(first.Items) != 1 || first.Items[0].ID != "market-sanaa" || first.NextCursor == "" {
		t.Fatalf("wrong search first page: %+v", first)
	}
	cursor := url.QueryEscape(first.NextCursor)
	readDiscoveryJSON(t, scheduled, target+"&cursor="+cursor, 200, &second)
	if len(second.Items) != 1 || second.Items[0].ID != "market-sanaa-paused" || second.NextCursor != "" {
		t.Fatalf("wrong search continuation: %+v", second)
	}
	oldScope := fmt.Sprintf("sanaa:%x", sha256.Sum256([]byte("\u0645\u062a\u062c\u0631")))
	old := makeCursor(pageCursor{Kind: "stores", Scope: oldScope, After: "market-sanaa", Revision: second.Revision})
	for _, changed := range []string{target + "&cursor=" + url.QueryEscape(old), path + "&cursor=" + cursor, "/v1/public/stores?city_id=aden&q=" + url.QueryEscape("\u0645\u062a\u062c\u0631") + "&cursor=" + cursor, path + "&q=" + url.QueryEscape("\u0623") + "&cursor=" + cursor} {
		var denied map[string]string
		readDiscoveryJSON(t, scheduled, changed, 400, &denied)
		if denied["error"] != "INVALID_CURSOR" {
			t.Fatalf("cross search cursor: %v", denied)
		}
	}
}

func TestOwnerBackedOfferSearch(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	const path = "/v1/public/stores/market-sanaa/offers"
	mutate := func(query string) {
		t.Helper()
		tx, err := owner.DB.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if _, err = tx.ExecContext(t.Context(), query); err != nil {
			t.Fatal(err)
		}
		if err = tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	mutate("UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".products SET name=CASE id WHEN 'p-flour' THEN 'Flour \u062f\u064e\u0642\u0650\u0640\u064a\u0642 \u0623\u064f\u0631\u0652\u0632' WHEN 'p-water' THEN 'flour \u0645\u0627\u0621' ELSE name END WHERE store_id='market-sanaa'")
	for _, tc := range []struct {
		query string
		count int
	}{{"flour", 2}, {"FLOUR", 2}, {" \u062f\u0642\u064a\u0642 ", 1}, {"\u0627\u0631\u0632", 1}, {"\u0645\u0627\u0621", 1}, {"\u0640\u064e", 0}, {"\u063a\u064a\u0631 \u0645\u0646\u0634\u0648\u0631", 0}, {"\u0646\u0641\u062f\u062a", 0}, {"%", 0}, {"_", 0}, {"' OR true --", 0}} {
		var got page[map[string]any]
		readDiscoveryJSON(t, server, path+"?q="+url.QueryEscape(tc.query), 200, &got)
		if len(got.Items) != tc.count {
			t.Fatalf("offer search %q: %+v", tc.query, got)
		}
		for _, item := range got.Items {
			if len(item) != 6 || item["storeId"] != "market-sanaa" || item["available"] != true {
				t.Fatalf("private or foreign offer: %v", item)
			}
		}
	}
	t.Run("marketplace", func(t *testing.T) {
		// Add independently eligible and excluded Offers to other Stores in the
		// disposable owner fixture. All share the search term, but only
		// published MARKETPLACE in the selected city/vertical may appear.
		schema := pq.QuoteIdentifier(owner.Schema)
		for _, store := range []string{"market-sanaa-paused", "direct-sanaa", "draft-sanaa", "market-aden", "disabled-vertical-store"} {
			product, variant, offer := "p-"+store, "v-"+store, "z-"+store
			if _, err := owner.DB.ExecContext(t.Context(), "INSERT INTO "+schema+".products(id,store_id,name,active) VALUES($1,$2,'flour',true)", product, store); err != nil {
				t.Fatal(err)
			}
			if _, err := owner.DB.ExecContext(t.Context(), "INSERT INTO "+schema+".variants(id,product_id,sellable,required_attributes_valid) VALUES($1,$2,true,true)", variant, product); err != nil {
				t.Fatal(err)
			}
			if _, err := owner.DB.ExecContext(t.Context(), "INSERT INTO "+schema+".offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units) VALUES($1,$2,$3,$4,true,true,9223372036854775807,1)", offer, store, product, variant); err != nil {
				t.Fatal(err)
			}
		}
		const route = "/v1/public/offers?city_id=sanaa&vertical_id=grocery&q=flour&limit=1"
		var first, second page[map[string]any]
		readDiscoveryJSON(t, server, route, 200, &first)
		if len(first.Items) != 1 || first.NextCursor == "" {
			t.Fatalf("first marketplace page: %+v", first)
		}
		hit := first.Items[0]
		offer, ok := hit["offer"].(map[string]any)
		if !ok || len(hit) != 4 || len(offer) != 6 || offer["id"] != "of-flour" ||
			offer["storeId"] != "market-sanaa" || hit["cityId"] != "sanaa" || hit["verticalId"] != "grocery" || hit["storeName"] == "" {
			t.Fatalf("wrong marketplace projection: %+v", hit)
		}
		cursor := url.QueryEscape(first.NextCursor)
		readDiscoveryJSON(t, server, route+"&cursor="+cursor, 200, &second)
		if len(second.Items) != 1 || second.Items[0]["offer"].(map[string]any)["id"] != "of-water" || second.NextCursor == "" || first.Revision != second.Revision {
			t.Fatalf("wrong marketplace continuation: %+v", second)
		}
		var third page[map[string]any]
		readDiscoveryJSON(t, server, route+"&cursor="+url.QueryEscape(second.NextCursor), 200, &third)
		if len(third.Items) != 1 || third.NextCursor != "" || third.Revision != first.Revision {
			t.Fatalf("third marketplace page: %+v", third)
		}
		last := third.Items[0]["offer"].(map[string]any)
		if last["storeId"] != "market-sanaa-paused" || last["priceYer"] != "9223372036854775807" {
			t.Fatalf("wrong other Store or exact amount: %+v", last)
		}
		for _, changed := range []string{
			"/v1/public/offers?city_id=aden&vertical_id=grocery&q=flour",
			"/v1/public/offers?city_id=sanaa&q=flour",
			"/v1/public/offers?city_id=sanaa&vertical_id=grocery&q=water",
			path + "?q=flour",
		} {
			var denied map[string]string
			readDiscoveryJSON(t, server, changed+"&cursor="+cursor, 400, &denied)
			if denied["error"] != "INVALID_CURSOR" {
				t.Fatalf("cross-scope continuation: %v", denied)
			}
		}
		for _, query := range []string{"city_id=sanaa&vertical_id=disabled-vertical&q=flour", "city_id=sanaa&q=%25"} {
			var empty page[map[string]any]
			readDiscoveryJSON(t, server, "/v1/public/offers?"+query, 200, &empty)
			if len(empty.Items) != 0 {
				t.Fatalf("out-of-scope offers: %+v", empty)
			}
		}
		var aden page[map[string]any]
		readDiscoveryJSON(t, server, "/v1/public/offers?city_id=aden&q=flour", 200, &aden)
		if len(aden.Items) != 1 || aden.Items[0]["offer"].(map[string]any)["storeId"] != "market-aden" {
			t.Fatalf("city isolation: %+v", aden)
		}
		// Existing Store-only tests require DIRECT to remain empty.
		for _, store := range []string{"market-sanaa-paused", "direct-sanaa", "draft-sanaa", "market-aden", "disabled-vertical-store"} {
			if _, err := owner.DB.ExecContext(t.Context(), "DELETE FROM "+schema+".offers WHERE id=$1", "z-"+store); err != nil {
				t.Fatal(err)
			}
			if _, err := owner.DB.ExecContext(t.Context(), "DELETE FROM "+schema+".variants WHERE id=$1", "v-"+store); err != nil {
				t.Fatal(err)
			}
			if _, err := owner.DB.ExecContext(t.Context(), "DELETE FROM "+schema+".products WHERE id=$1", "p-"+store); err != nil {
				t.Fatal(err)
			}
		}
	})
	target := path + "?limit=1&q=flour"
	var first, second page[map[string]any]
	readDiscoveryJSON(t, server, target, 200, &first)
	if len(first.Items) != 1 || first.Items[0]["id"] != "of-flour" || first.NextCursor == "" {
		t.Fatalf("wrong offer first page: %+v", first)
	}
	cursor := url.QueryEscape(first.NextCursor)
	readDiscoveryJSON(t, server, target+"&cursor="+cursor, 200, &second)
	if len(second.Items) != 1 || second.Items[0]["id"] != "of-water" || second.NextCursor != "" {
		t.Fatalf("wrong offer continuation: %+v", second)
	}
	for _, changed := range []string{path + "?cursor=" + cursor, path + "?q=" + url.QueryEscape("\u062f\u0642\u064a\u0642") + "&cursor=" + cursor, "/v1/public/stores/direct-sanaa/offers?q=flour&cursor=" + cursor} {
		var denied map[string]string
		readDiscoveryJSON(t, server, changed, 400, &denied)
		if denied["error"] != "INVALID_CURSOR" {
			t.Fatalf("cross offer search: %v", denied)
		}
	}
	var legacy, blank page[map[string]any]
	readDiscoveryJSON(t, server, path+"?limit=1", 200, &legacy)
	if legacy.NextCursor == "" {
		t.Fatal("missing legacy cursor")
	}
	readDiscoveryJSON(t, server, path+"?limit=1&q=+++&cursor="+url.QueryEscape(legacy.NextCursor), 200, &blank)
	if len(blank.Items) != 1 || blank.Items[0]["id"] != "of-water" {
		t.Fatalf("blank search continuation: %+v", blank)
	}
	for _, id := range []string{"draft-sanaa", "disabled-vertical-store"} {
		var denied map[string]string
		readDiscoveryJSON(t, server, "/v1/public/stores/"+id+"/offers?q=flour", 404, &denied)
		if denied["error"] != "NOT_FOUND" {
			t.Fatalf("hidden Store disclosed: %v", denied)
		}
	}
	var direct page[map[string]any]
	readDiscoveryJSON(t, server, "/v1/public/stores/direct-sanaa/offers?q=flour", 200, &direct)
	if len(direct.Items) != 0 {
		t.Fatal("cross Store offers")
	}
	for _, tc := range []struct{ deny, restore string }{
		{"UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".products SET active=false WHERE id='p-flour'", "UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".products SET active=true WHERE id='p-flour'"},
		{"UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".variants SET sellable=false WHERE id='v-p-flour'", "UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".variants SET sellable=true WHERE id='v-p-flour'"},
		{"UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".variants SET required_attributes_valid=false WHERE id='v-p-flour'", "UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".variants SET required_attributes_valid=true WHERE id='v-p-flour'"},
		{"UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".offers SET available=false WHERE id='of-flour'", "UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".offers SET available=true WHERE id='of-flour'"},
		{"UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".offers SET price_yer=0 WHERE id='of-flour'", "UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".offers SET price_yer=1200 WHERE id='of-flour'"},
	} {
		mutate(tc.deny)
		var denied page[map[string]any]
		readDiscoveryJSON(t, server, path+"?q="+url.QueryEscape("\u062f\u0642\u064a\u0642"), 200, &denied)
		if len(denied.Items) != 0 {
			t.Fatalf("ineligible offer exposed: %+v", denied)
		}
		mutate(tc.restore)
	}
	mutate("UPDATE " + pq.QuoteIdentifier(owner.Schema) + ".stores SET published=false WHERE id='market-sanaa'")
	var denied map[string]string
	readDiscoveryJSON(t, server, target+"&cursor="+cursor, 404, &denied)
	if denied["error"] != "NOT_FOUND" {
		t.Fatalf("withdrawn Store disclosed: %v", denied)
	}
	if err := ownerbootstrap.ImportSynthetic(t.Context(), owner.DB, owner.Schema); err != nil {
		t.Fatal(err)
	}
	denied = nil
	readDiscoveryJSON(t, server, target+"&cursor="+cursor, 409, &denied)
	if denied["error"] != "STALE_CURSOR" {
		t.Fatalf("stale offer cursor: %v", denied)
	}
}

func TestPublicListingSingleAdmission(t *testing.T) {
	server := httptest.NewServer(&Server{})
	defer server.Close()
	for _, tc := range []struct {
		path, code string
		status     int
	}{
		{"/v1/public/cities?limit=%31", "OWNER_UNAVAILABLE", 503},
		{"/v1/public/cities?cursor=bad&limit=0", "INVALID_CURSOR", 400},
		{"/v1/public/verticals?city_id=sanaa&limit=1", "OWNER_UNAVAILABLE", 503},
		{"/v1/public/verticals?city_id=sanaa&cursor=", "INVALID_REQUEST", 400},
		{"/v1/public/stores?city_id=sanaa&q=", "OWNER_UNAVAILABLE", 503},
		{"/v1/public/stores?city_id=sanaa&%63ity_id=aden", "INVALID_REQUEST", 400},
		{"/v1/public/stores?city_id=sanaa&vertical_id=grocery&limit=2", "OWNER_UNAVAILABLE", 503},
		{"/v1/public/offers?city_id=sanaa&q=a%26b", "OWNER_UNAVAILABLE", 503},
		{"/v1/public/offers?city_id=sanaa&vertical_id=FOOD", "INVALID_VERTICAL", 400},
		{"/v1/public/stores/store-a/offers?q=%ZZ", "INVALID_SEARCH", 400},
		{"/v1/public/stores/store-a/offers?city_id=sanaa", "INVALID_REQUEST", 400},
		{"/v1/public/stores/store-a/offers?limit=01", "INVALID_LIMIT", 400},
		{"/v1/public/stores/store-a/offers?limit=1&%6cimit=2", "INVALID_REQUEST", 400},
	} {
		var failure map[string]string
		readDiscoveryJSON(t, server, tc.path, tc.status, &failure)
		if failure["error"] != tc.code {
			t.Errorf("%s: %v want %s", tc.path, failure, tc.code)
		}
	}
}
