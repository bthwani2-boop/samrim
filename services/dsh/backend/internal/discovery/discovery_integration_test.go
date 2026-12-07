package discovery

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"github.com/lib/pq"
)

func newDiscoveryTestOwner(t *testing.T) *Owner {
	t.Helper()
	db, schema := testfixture.OpenRegressionOwner(t)
	owner, err := New(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	return owner
}

func newDiscoveryTestServer(t *testing.T, owner *Owner) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(&Server{Owner: owner, AllowedOrigins: map[string]bool{"http://localhost:18101": true}})
	t.Cleanup(server.Close)
	return server
}

func seededDiscoveryFixture(t *testing.T) (*Owner, *httptest.Server) {
	t.Helper()
	owner := newDiscoveryTestOwner(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	if err := ownerbootstrap.BootstrapFresh(ctx, owner.DB, owner.Schema, testfixture.DSHBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	if err := ownerbootstrap.ImportSynthetic(ctx, owner.DB, owner.Schema); err != nil {
		t.Fatal(err)
	}
	return owner, newDiscoveryTestServer(t, owner)
}

func readDiscoveryJSON(t *testing.T, server *httptest.Server, path string, status int, target any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != status || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("%s: status=%d expected=%d cache=%q", path, resp.StatusCode, status, resp.Header.Get("Cache-Control"))
	}
	if err := json.NewDecoder(resp.Body).Decode(target); err != nil {
		t.Fatal(err)
	}
}

func TestOwnerBackedMarketplaceVisibility(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	var raw json.RawMessage
	readDiscoveryJSON(t, server, "/v1/public/stores?city_id=sanaa", 200, &raw)
	var listed page[publicStore]
	if err := json.Unmarshal(raw, &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Items) != 2 || listed.Items[0].ID != "market-sanaa" || listed.Items[1].ID != "market-sanaa-paused" {
		t.Fatalf("unexpected public marketplace: %s", raw)
	}
	for _, item := range listed.Items {
		if item.OrderingAvailable {
			t.Fatal("unsupported checkout shown as available")
		}
	}
	for _, private := range []string{"owner-a", "owner-b", "direct-sanaa", "draft-sanaa", "market-aden", "disabled-vertical-store"} {
		if strings.Contains(string(raw), private) {
			t.Fatalf("public data leak: %s", raw)
		}
	}
	var empty page[publicStore]
	readDiscoveryJSON(t, server, "/v1/public/stores?city_id=unknown", 200, &empty)
	if len(empty.Items) != 0 {
		t.Fatal("unknown city not empty")
	}
	var detail publicStore
	readDiscoveryJSON(t, server, "/v1/public/stores/direct-sanaa", 200, &detail)
	if detail.ID != "direct-sanaa" {
		t.Fatal("published Direct link not accessible")
	}
	const description = "متجر سلع منزلية في صنعاء"
	if _, err := owner.DB.ExecContext(t.Context(), "INSERT INTO "+pq.QuoteIdentifier(owner.Schema)+
		".stores(id,owner_actor_id,city_id,vertical_id,relation,name,description,published) VALUES ('profile-sanaa','merchant-a','sanaa','grocery','DIRECT','Store with profile',$1,true)", description); err != nil {
		t.Fatal(err)
	}
	profilePath := "/v1/public/stores/profile-sanaa"
	base := readDiscoveryPage(t, server, profilePath, 200)
	if _, present := base["description"]; present {
		t.Fatalf("unqualified public detail exposed description: %v", base)
	}
	profile := readDiscoveryPage(t, server, profilePath+"?profile=1", 200)
	if profile["description"] != description || len(profile) != len(base)+1 {
		t.Fatalf("unexpected published profile: %v", profile)
	}
	readDiscoveryPage(t, server, profilePath+"?profile=1&profile=1", 400)
	if _, err := owner.DB.ExecContext(t.Context(), "UPDATE "+pq.QuoteIdentifier(owner.Schema)+".stores SET published=false WHERE id='profile-sanaa'"); err != nil {
		t.Fatal(err)
	}
	readDiscoveryPage(t, server, profilePath+"?profile=1", 404)
	for _, id := range []string{"draft-sanaa", "disabled-vertical-store"} {
		var failure map[string]string
		readDiscoveryJSON(t, server, "/v1/public/stores/"+id, 404, &failure)
		if len(failure) != 1 || failure["error"] != "NOT_FOUND" {
			t.Fatalf("private store disclosed: %v", failure)
		}
	}
	readDiscoveryJSON(t, server, "/v1/public/stores/market-sanaa-paused", 200, &detail)
	if detail.OrderabilityStatus != "OPERATIONALLY_UNAVAILABLE" || detail.OrderingAvailable {
		t.Fatalf("unexpected orderability: %+v", detail)
	}
}

func readDiscoveryPage(t *testing.T, server *httptest.Server, path string, status int) map[string]any {
	t.Helper()
	var body map[string]any
	readDiscoveryJSON(t, server, path, status, &body)
	return body
}

func discoveryItems(t *testing.T, body map[string]any) []any {
	t.Helper()
	items, ok := body["items"].([]any)
	if !ok {
		t.Fatalf("missing public items: %v", body)
	}
	return items
}

func TestOwnerBackedPublicStoreOperationalStatus(t *testing.T) {
	owner, unscheduled := seededDiscoveryFixture(t)
	ctx := t.Context()
	tx, err := owner.DB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var configured int
	if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM "+pq.QuoteIdentifier(owner.Schema)+".service_cities WHERE id IN ('sanaa','aden') AND timezone_name='Asia/Aden'").Scan(&configured); err != nil || configured != 2 {
		t.Fatalf("city timezones %d %v", configured, err)
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(owner.Schema)+`.store_operational_availability
 (store_id,store_timezone,paused_until,preparation_minutes,changed_by_actor,change_reason)
 VALUES ('market-sanaa','Asia/Aden',now()+interval '30 minutes',15,'private-actor','private-reason'),
 ('direct-sanaa','Asia/Aden',now()-interval '1 minute',15,'private-actor','private-reason'),
 ('market-aden','Asia/Aden',NULL,15,'private-actor','private-reason'),
 ('market-sanaa-paused','UTC',NULL,15,'private-actor','private-reason'),
 ('draft-sanaa','Asia/Aden',now()+interval '30 minutes',15,'private-actor','private-reason')
 ON CONFLICT (store_id) DO UPDATE SET paused_until=EXCLUDED.paused_until,
 preparation_minutes=EXCLUDED.preparation_minutes,store_timezone=EXCLUDED.store_timezone`); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO `+pq.QuoteIdentifier(owner.Schema)+`.store_operational_weekly_hours(store_id,weekday,opens_minute,closes_minute)
 SELECT 'market-aden',weekday,0,1440 FROM generate_series(0,6) weekday
 ON CONFLICT (store_id,weekday,opens_minute) DO NOTHING`); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(&Server{Owner: owner, StoreAvailabilityEnabled: true})
	t.Cleanup(server.Close)
	for _, tc := range []struct{ id, status string }{{"market-sanaa", "PAUSED"}, {"direct-sanaa", "CLOSED_BY_SCHEDULE"}, {"market-aden", "OPERATIONALLY_UNAVAILABLE"}, {"market-sanaa-paused", "OPERATIONALLY_UNAVAILABLE"}} {
		body := readDiscoveryPage(t, server, "/v1/public/stores/"+tc.id, 200)
		plain := readDiscoveryPage(t, unscheduled, "/v1/public/stores/"+tc.id, 200)
		if plain["orderabilityStatus"] != "OPERATIONALLY_UNAVAILABLE" || len(plain) != len(body) {
			t.Fatalf("disabled schedule projection changed: %v", plain)
		}
		for _, field := range []string{"id", "name", "cityId", "verticalId", "orderingAvailable"} {
			if plain[field] != body[field] {
				t.Fatalf("Store visibility diverged for %s/%s: %v vs %v", tc.id, field, plain[field], body[field])
			}
		}
		if len(body) != 6 || body["id"] != tc.id || body["orderingAvailable"] != false || body["orderabilityStatus"] != tc.status {
			t.Fatalf("wrong operational projection: %v", body)
		}
	}
	const path = "/v1/public/stores?city_id=sanaa"
	var first, second page[publicStore]
	readDiscoveryJSON(t, server, path+"&limit=1", 200, &first)
	if len(first.Items) != 1 || first.Items[0].ID != "market-sanaa" || first.Items[0].OrderabilityStatus != "PAUSED" || first.Items[0].OrderingAvailable || first.NextCursor == "" {
		t.Fatalf("wrong first page: %+v", first)
	}
	var plainFirst, plainSecond page[publicStore]
	readDiscoveryJSON(t, unscheduled, path+"&limit=1", 200, &plainFirst)
	readDiscoveryJSON(t, unscheduled, path+"&limit=1&cursor="+url.QueryEscape(plainFirst.NextCursor), 200, &plainSecond)
	if len(plainFirst.Items) != 1 || len(plainSecond.Items) != 1 ||
		plainFirst.Items[0].ID != first.Items[0].ID || plainFirst.NextCursor != first.NextCursor ||
		plainSecond.Items[0].ID != "market-sanaa-paused" || plainSecond.NextCursor != "" {
		t.Fatalf("schedule capability changed marketplace membership or cursor: %+v %+v", plainFirst, plainSecond)
	}
	readDiscoveryJSON(t, server, path+"&limit=1&cursor="+url.QueryEscape(first.NextCursor), 200, &second)
	if len(second.Items) != 1 || second.Items[0].ID != "market-sanaa-paused" || second.Items[0].OrderingAvailable || second.NextCursor != "" {
		t.Fatalf("wrong continuation: %+v", second)
	}
	for _, selector := range []string{"q=" + url.QueryEscape("' OR true --"), "vertical_id=disabled-vertical"} {
		body := readDiscoveryPage(t, server, path+"&"+selector, 200)
		if len(discoveryItems(t, body)) != 0 {
			t.Fatalf("selector leaked Store: %v", body)
		}
	}
	for _, id := range []string{"draft-sanaa", "disabled-vertical-store"} {
		body := readDiscoveryPage(t, server, "/v1/public/stores/"+id, 404)
		if len(body) != 1 || body["error"] != "NOT_FOUND" {
			t.Fatalf("hidden Store exposed: %v", body)
		}
	}
}

func TestOwnerBackedOfferVisibilityAndCursorRecovery(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	const path = "/v1/public/stores/market-sanaa/offers"
	var first, second page[map[string]any]
	readDiscoveryJSON(t, server, path+"?limit=1", 200, &first)
	if len(first.Items) != 1 || len(first.Items[0]) != 6 || first.Items[0]["id"] != "of-flour" || first.Items[0]["priceYer"] != float64(1200) || first.NextCursor == "" {
		t.Fatalf("wrong initial offer page: %+v", first)
	}
	cursor := url.QueryEscape(first.NextCursor)
	readDiscoveryJSON(t, server, path+"?limit=1&cursor="+cursor, 200, &second)
	if len(second.Items) != 1 || second.Items[0]["id"] != "of-water" || second.Items[0]["priceYer"] != float64(150) || second.NextCursor != "" || second.Revision != first.Revision {
		t.Fatalf("wrong second offer page: %+v", second)
	}
	if len(discoveryItems(t, readDiscoveryPage(t, server, "/v1/public/stores/direct-sanaa/offers", 200))) != 0 {
		t.Fatal("Direct Store disclosed foreign Offers")
	}
	for _, tc := range []struct {
		path, code string
		status     int
	}{
		{"/v1/public/stores/draft-sanaa/offers", "NOT_FOUND", 404},
		{path + "?cursor=bad", "INVALID_CURSOR", 400},
		{path + "?limit=999", "INVALID_LIMIT", 400},
	} {
		body := readDiscoveryPage(t, server, tc.path, tc.status)
		if body["error"] != tc.code {
			t.Fatalf("unexpected rejection: %v", body)
		}
	}
	if err := ownerbootstrap.ImportSynthetic(t.Context(), owner.DB, owner.Schema); err != nil {
		t.Fatal(err)
	}
	if body := readDiscoveryPage(t, server, path+"?limit=1&cursor="+cursor, 409); body["error"] != "STALE_CURSOR" {
		t.Fatalf("stale cursor admitted: %v", body)
	}
}

func TestOwnerBackedUnpublishedStoreRejectsOfferContinuation(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	const path = "/v1/public/stores/market-sanaa"
	var first page[publicOffer]
	readDiscoveryJSON(t, server, path+"/offers?limit=1", 200, &first)
	if first.NextCursor == "" {
		t.Fatal("missing published cursor")
	}
	ctx := t.Context()
	tx, err := owner.DB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "UPDATE "+pq.QuoteIdentifier(owner.Schema)+".stores SET published=false WHERE id='market-sanaa'"); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	readback, err := owner.viewTx(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var published bool
	err = readback.QueryRowContext(ctx, "SELECT published FROM "+pq.QuoteIdentifier(owner.Schema)+".stores WHERE id='market-sanaa'").Scan(&published)
	_ = readback.Rollback()
	if err != nil || published {
		t.Fatalf("durable withdrawal not proven: %t %v", published, err)
	}
	for _, target := range []string{path, path + "/offers?limit=1&cursor=" + url.QueryEscape(first.NextCursor)} {
		body := readDiscoveryPage(t, server, target, 404)
		if len(body) != 1 || body["error"] != "NOT_FOUND" {
			t.Fatalf("withdrawn Store exposed: %v", body)
		}
	}
}

func TestOwnerBackedConcurrentReadsAndSafeFailures(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 20; i++ {
		wg.Go(func() {
			<-start
			// Avoid Fatal from a non-test goroutine. Collect actual result and error.
			req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/v1/public/stores?city_id=sanaa", nil)
			if err != nil {
				t.Error(err)
				return
			}
			resp, err := server.Client().Do(req)
			if err != nil {
				t.Error(err)
				return
			}
			defer resp.Body.Close()
			var got page[publicStore]
			if err = json.NewDecoder(resp.Body).Decode(&got); err != nil || resp.StatusCode != 200 || len(got.Items) != 2 || got.Items[0].ID != "market-sanaa" || got.Items[1].ID != "market-sanaa-paused" {
				t.Errorf("concurrent owner read: %d %+v %v", resp.StatusCode, got, err)
			}
		})
	}
	wg.Go(func() {
		<-start
		if err := ownerbootstrap.ImportSynthetic(t.Context(), owner.DB, owner.Schema); err != nil {
			t.Error(err)
		}
	})
	close(start)
	wg.Wait()
	for _, tc := range []struct {
		path, code string
		status     int
	}{{"/v1/public/stores?city_id=INVALID", "INVALID_CITY", 400}, {"/v1/public/stores/../../private", "NOT_FOUND", 404}} {
		body := readDiscoveryPage(t, server, tc.path, tc.status)
		if body["error"] != tc.code {
			t.Fatalf("unexpected rejection: %v", body)
		}
	}
	if _, err := New(owner.DB, "x;drop"); err == nil {
		t.Fatal("SQL identifier injection admitted")
	}
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/v1/public/stores?city_id=sanaa", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 405 {
		t.Fatalf("public write accepted: %d", resp.StatusCode)
	}
	t.Run("public-revision-domain", testPublicRevisionDomain)
}

func testPublicRevisionDomain(t *testing.T) {
	const maxSafeRevision int64 = 9007199254740991
	owner, server := seededDiscoveryFixture(t)
	ctx := t.Context()
	table := owner.Schema + ".public_revision"
	offer := owner.Schema + ".offers"
	setRevision := func(v int64) {
		t.Helper()
		if _, err := owner.DB.ExecContext(ctx, "UPDATE "+table+" SET revision=$1 WHERE singleton", v); err != nil {
			t.Fatal(err)
		}
	}
	readRevision := func(want int64) {
		t.Helper()
		var got int64
		if err := owner.DB.QueryRowContext(ctx, "SELECT revision FROM "+table+" WHERE singleton").Scan(&got); err != nil || got != want {
			t.Fatalf("revision readback=%d, want=%d, error=%v", got, want, err)
		}
	}
	setPrice := func(price int64) {
		t.Helper()
		if _, err := owner.DB.ExecContext(ctx, "UPDATE "+offer+" SET price_yer=$1 WHERE id='of-flour'", price); err != nil {
			t.Fatal(err)
		}
	}
	readPrice := func(want int64) {
		t.Helper()
		var got int64
		if err := owner.DB.QueryRowContext(ctx, "SELECT price_yer FROM "+offer+" WHERE id='of-flour'").Scan(&got); err != nil || got != want {
			t.Fatalf("Offer price readback=%d, want=%d, error=%v", got, want, err)
		}
	}
	paths := []string{"/v1/public/cities?limit=1", "/v1/public/verticals?city_id=sanaa&limit=1", "/v1/public/stores?city_id=sanaa&limit=1", "/v1/public/stores/market-sanaa/offers?limit=1"}
	readPages := func(want int64) {
		t.Helper()
		for _, path := range paths {
			var result page[json.RawMessage]
			readDiscoveryJSON(t, server, path, http.StatusOK, &result)
			if result.Revision != want {
				t.Fatalf("%s revision=%d, want=%d", path, result.Revision, want)
			}
		}
	}
	rejectPages := func() {
		t.Helper()
		for _, path := range append([]string{"/health"}, paths...) {
			body := readDiscoveryPage(t, server, path, http.StatusServiceUnavailable)
			if len(body) != 1 || body["error"] != "OWNER_UNAVAILABLE" {
				t.Fatalf("%s exposed invalid revision: %v", path, body)
			}
		}
	}
	// At the last writable version, concurrent owner imports must commit
	// exactly once. The losing transaction must never publish a new snapshot.
	setRevision(maxSafeRevision - 1)
	readPages(maxSafeRevision - 1)
	results := make(chan error, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() { results <- ownerbootstrap.ImportSynthetic(ctx, owner.DB, owner.Schema) })
	}
	wg.Wait()
	close(results)
	committed := 0
	for err := range results {
		if err == nil {
			committed++
		}
	}
	if committed != 1 {
		t.Fatalf("terminal concurrent revision admitted %d commits, want one", committed)
	}
	readRevision(maxSafeRevision)
	readPages(maxSafeRevision)
	for _, bad := range []int64{-1, maxSafeRevision + 1, 9223372036854775807} {
		if _, err := owner.DB.ExecContext(ctx, "UPDATE "+table+" SET revision=$1 WHERE singleton", bad); err == nil {
			t.Fatalf("fresh owner accepted out-of-domain revision %d", bad)
		}
		readRevision(maxSafeRevision)
	}
	const sentinel int64 = 77777
	setPrice(sentinel)
	if err := ownerbootstrap.ImportSynthetic(ctx, owner.DB, owner.Schema); err == nil {
		t.Fatal("terminal revision silently advanced")
	}
	readRevision(maxSafeRevision)
	readPrice(sentinel)
	// The disposable fixture alone models an older/corrupt schema to prove
	// fail-closed reads. No retained schema or data is changed by this test.
	if _, err := owner.DB.ExecContext(ctx, "ALTER TABLE "+table+" DROP CONSTRAINT public_revision_revision_check"); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []int64{-1, maxSafeRevision + 1} {
		setRevision(bad)
		rejectPages()
		if err := ownerbootstrap.ImportSynthetic(ctx, owner.DB, owner.Schema); err == nil {
			t.Fatalf("invalid persisted revision %d admitted write", bad)
		}
		readRevision(bad)
		readPrice(sentinel)
	}
	if _, err := owner.DB.ExecContext(ctx, "DELETE FROM "+table+" WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	rejectPages()
	if err := ownerbootstrap.ImportSynthetic(ctx, owner.DB, owner.Schema); err == nil {
		t.Fatal("missing revision row admitted owner mutation")
	}
	readPrice(sentinel)
}

func TestDiscoveryQueriesRejectTemporaryRelationsOnPooledConnection(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	owner.DB.SetMaxOpenConns(1)
	ctx := t.Context()
	other, err := New(owner.DB, owner.Schema+"_absent")
	if err != nil {
		t.Fatal(err)
	}
	var before string
	if err := owner.DB.QueryRowContext(ctx, "SHOW search_path").Scan(&before); err != nil {
		t.Fatal(err)
	}
	for _, relation := range []string{"public_revision", "stores", "service_cities", "verticals", "offers", "products", "variants"} {
		if _, err = owner.DB.ExecContext(ctx, "CREATE TEMP TABLE "+relation+" AS SELECT * FROM "+owner.Schema+"."+relation); err != nil {
			t.Fatal(err)
		}
	}
	missing := newDiscoveryTestServer(t, other)
	paths := []string{"/health", "/v1/public/cities", "/v1/public/verticals?city_id=sanaa", "/v1/public/stores?city_id=sanaa", "/v1/public/stores/market-sanaa", "/v1/public/stores/market-sanaa/offers", "/v1/public/stores/market-sanaa/offers/of-flour/estimate?quantity=1"}
	for _, path := range paths {
		body := readDiscoveryPage(t, missing, path, 503)
		if len(body) != 1 || body["error"] != "OWNER_UNAVAILABLE" {
			t.Fatalf("temporary relation substituted for absent owner: %v", body)
		}
	}
	for _, path := range paths {
		body := readDiscoveryPage(t, server, path, 503)
		if len(body) != 1 || body["error"] != "OWNER_UNAVAILABLE" {
			t.Fatalf("contaminated connection admitted: %v", body)
		}
	}
	var after string
	if err := owner.DB.QueryRowContext(ctx, "SHOW search_path").Scan(&after); err != nil || after != before {
		t.Fatalf("pooled session search_path changed: %q -> %q: %v", before, after, err)
	}
	// Only the test closes its disposable contaminated idle connection.
	// Production never deletes session state or silently retries.
	owner.DB.SetMaxIdleConns(0)
	owner.DB.SetMaxIdleConns(1)
	if body := readDiscoveryPage(t, server, "/v1/public/stores/market-sanaa", 200); body["id"] != "market-sanaa" {
		t.Fatalf("valid owner not restored on a clean connection: %v", body)
	}
}

func TestOwnerBackedDiscoveryDemoSeed(t *testing.T) {
	base := newDiscoveryTestOwner(t)
	owner, err := New(base.DB, "dsh_test_demo_"+strings.TrimPrefix(base.Schema, "dsh_test_discovery_"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	if err = ownerbootstrap.BootstrapFresh(ctx, owner.DB, owner.Schema, testfixture.DSHBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	if err = ownerbootstrap.ImportSynthetic(ctx, owner.DB, owner.Schema); err == nil {
		t.Fatal("regression seed admitted demo schema")
	}
	outcomes := make(chan error, 2)
	var wg sync.WaitGroup
	for range 2 {
		wg.Go(func() { outcomes <- ownerbootstrap.ImportSyntheticDemo(ctx, owner.DB, owner.Schema) })
	}
	wg.Wait()
	close(outcomes)
	committed := 0
	for err := range outcomes {
		if err == nil {
			committed++
		} else if !strings.Contains(err.Error(), "empty demo schema") {
			t.Fatal(err)
		}
	}
	if committed != 1 {
		t.Fatalf("expected one seed commit, got %d", committed)
	}
	readback := func() {
		t.Helper()
		var stores, products, variants, offers int
		var revision int64
		q := "SELECT (SELECT count(*) FROM " + owner.Schema + ".stores),(SELECT count(*) FROM " + owner.Schema + ".products),(SELECT count(*) FROM " + owner.Schema + ".variants),(SELECT count(*) FROM " + owner.Schema + ".offers),(SELECT revision FROM " + owner.Schema + ".public_revision WHERE singleton)"
		if err := owner.DB.QueryRowContext(ctx, q).Scan(&stores, &products, &variants, &offers, &revision); err != nil || stores != 30 || products != 500 || variants != 500 || offers != 500 || revision != 1 {
			t.Fatalf("wrong demo facts %d/%d/%d/%d revision %d: %v", stores, products, variants, offers, revision, err)
		}
	}
	readback()
	if err = ownerbootstrap.ImportSyntheticDemo(ctx, owner.DB, owner.Schema); err == nil {
		t.Fatal("demo reimport admitted")
	}
	server := newDiscoveryTestServer(t, owner)
	for _, tc := range []struct {
		path string
		want int
	}{{"/v1/public/stores?city_id=sanaa&limit=20", 25}, {"/v1/public/stores?city_id=aden&limit=20", 3}, {"/v1/public/stores/demo-store-01/offers?limit=20", 23}} {
		seen := map[string]bool{}
		path := tc.path
		for i := 0; i < 4; i++ {
			var got page[map[string]any]
			readDiscoveryJSON(t, server, path, 200, &got)
			if got.Revision != 1 {
				t.Fatalf("demo revision %d", got.Revision)
			}
			for _, item := range got.Items {
				id, ok := item["id"].(string)
				if !ok || id == "" || seen[id] || item["orderingAvailable"] == true {
					t.Fatalf("invalid demo result %v", item)
				}
				seen[id] = true
			}
			if got.NextCursor == "" {
				if len(seen) != tc.want {
					t.Fatalf("%s: %d want %d", tc.path, len(seen), tc.want)
				}
				break
			}
			if i == 3 {
				t.Fatal("demo pagination did not terminate")
			}
			path = tc.path + "&cursor=" + url.QueryEscape(got.NextCursor)
		}
	}
	if body := readDiscoveryPage(t, server, "/v1/public/stores/demo-store-29", 200); body["id"] != "demo-store-29" {
		t.Fatalf("Direct link missing: %v", body)
	}
	if body := readDiscoveryPage(t, server, "/v1/public/stores/demo-store-30", 404); body["error"] != "NOT_FOUND" {
		t.Fatalf("draft exposed: %v", body)
	}
	readback()
	if err = ownerbootstrap.ImportSyntheticDemo(ctx, base.DB, base.Schema); err == nil {
		t.Fatal("ordinary schema accepted demo import")
	}
}

func TestDiscoveryOwnerSchemaAdmission(t *testing.T) {
	db, err := sql.Open("postgres", "host=127.0.0.1 port=1 user=unused dbname=unused sslmode=disable connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, schema := range []string{"public", "identity_test_fake", "dsh_test_"} {
		if owner, err := New(db, schema); err == nil || owner != nil {
			t.Fatalf("foreign or malformed schema admitted: %s", schema)
		}
	}
	for _, schema := range []string{"dsh", "dsh_test_new"} {
		if owner, err := New(db, schema); err != nil || owner == nil {
			t.Fatalf("valid schema rejected: %s: %v", schema, err)
		}
	}
	if owner, err := New(nil, "dsh"); err == nil || owner != nil {
		t.Fatal("nil database admitted")
	}
}
