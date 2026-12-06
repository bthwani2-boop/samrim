package customercart

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"reflect"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func assertFavoriteState(t *testing.T, value map[string]any, actor, store string, favorite bool) {
	t.Helper()
	want := map[string]any{"actorId": actor, "storeId": store, "favorite": favorite}
	if !reflect.DeepEqual(value, want) {
		t.Fatalf("favorite state = %v, want %v", value, want)
	}
}

func assertFavoritePage(t *testing.T, value map[string]any, actor, cursor string, ids ...string) {
	t.Helper()
	storeIDs := make([]any, len(ids))
	for i, id := range ids {
		storeIDs[i] = id
	}
	want := map[string]any{"actorId": actor, "storeIds": storeIDs}
	if cursor != "" {
		want["nextCursor"] = cursor
	}
	if !reflect.DeepEqual(value, want) {
		t.Fatalf("favorite page = %v, want %v", value, want)
	}
}

func verifyFavoritesOnRealPostgres(t *testing.T, ctx context.Context, db *sql.DB, schema string, h http.Handler, sessions *testfixture.CustomerSession) {
	t.Helper()
	const customer = "customer-a"
	const foreign = "customer-b"
	const store = "store-a"
	const add = `{"favorite":true}`
	const remove = `{"favorite":false}`
	call := func(method, suffix, actor, body string) map[string]any {
		t.Helper()
		return testfixture.FavoriteCall(t, h, method, suffix, actor, body, 200, "")
	}
	count := func(id string, want int) {
		t.Helper()
		var got int
		err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".customer_favorite_stores WHERE actor_id=$1 AND store_id=$2", customer, id).Scan(&got)
		if err != nil || got != want {
			t.Fatalf("durable favorite %s count %d, want %d: %v", id, got, want, err)
		}
	}
	exec := func(query string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query); err != nil {
			t.Fatal(err)
		}
	}
	assertFavoriteState(t, call("PUT", "/"+store, customer, add), customer, store, true)
	assertFavoriteState(t, call("PUT", "/"+store, customer, add), customer, store, true)
	assertFavoriteState(t, call("GET", "/"+store, foreign, ""), foreign, store, false)
	assertFavoritePage(t, call("GET", "", customer, ""), customer, "", store)
	assertFavoritePage(t, call("GET", "", foreign, ""), foreign, "")
	count(store, 1)
	testfixture.FavoriteCall(t, h, "PUT", "/unknown", customer, add, 404, "STORE_UNAVAILABLE")
	count("unknown", 0)

	// Every input of the public Store eligibility decision must affect both
	// private projections and the write boundary, without destroying an
	// existing preference. Restoration is an owner fact, not a new write.
	for _, gate := range []struct {
		name, disable, restore string
	}{
		{"publication", ".stores SET published=false WHERE id='store-a'", ".stores SET published=true WHERE id='store-a'"},
		{"city", ".service_cities SET active=false WHERE id='sanaa'", ".service_cities SET active=true WHERE id='sanaa'"},
		{"vertical", ".verticals SET active=false WHERE id='grocery'", ".verticals SET active=true WHERE id='grocery'"},
	} {
		t.Logf("checking favorite visibility gate: %s", gate.name)
		exec("UPDATE " + schema + gate.disable)
		assertFavoritePage(t, call("GET", "", customer, ""), customer, "")
		assertFavoriteState(t, call("GET", "/"+store, customer, ""), customer, store, false)
		assertFavoriteState(t, call("GET", "/"+store, foreign, ""), foreign, store, false)
		testfixture.FavoriteCall(t, h, "PUT", "/"+store, customer, add, 404, "STORE_UNAVAILABLE")
		testfixture.FavoriteCall(t, h, "PUT", "/"+store, foreign, add, 404, "STORE_UNAVAILABLE")
		count(store, 1)
		var otherCount int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".customer_favorite_stores WHERE actor_id=$1 AND store_id=$2", foreign, store).Scan(&otherCount); err != nil || otherCount != 0 {
			t.Fatalf("%s denied foreign addition persisted: %d (%v)", gate.name, otherCount, err)
		}
		exec("UPDATE " + schema + gate.restore)
		assertFavoritePage(t, call("GET", "", customer, ""), customer, "", store)
		assertFavoriteState(t, call("GET", "/"+store, customer, ""), customer, store, true)
		count(store, 1)
		// Removal of a now-ineligible Store is always permitted for its
		// owner; republishing must not resurrect that removed preference.
		exec("UPDATE " + schema + gate.disable)
		assertFavoriteState(t, call("PUT", "/"+store, customer, remove), customer, store, false)
		count(store, 0)
		exec("UPDATE " + schema + gate.restore)
		assertFavoritePage(t, call("GET", "", customer, ""), customer, "")
		assertFavoriteState(t, call("GET", "/"+store, customer, ""), customer, store, false)
		assertFavoriteState(t, call("PUT", "/"+store, customer, add), customer, store, true)
		count(store, 1)
	}
	assertFavoriteState(t, call("PUT", "/"+store, customer, remove), customer, store, false)
	count(store, 0)

	// Verify both sides of the durable transaction boundary. Losing Identity
	// before commit denies the write; losing it after commit is unknown to
	// the caller, not an invitation to blindly repeat the mutation.
	for _, failure := range []struct {
		at, persisted int
		code          string
	}{
		{2, 0, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
		{3, 1, "OPERATION_RESULT_UNKNOWN"},
	} {
		fault := &testfixture.CustomerIdentityFailure{Delegate: sessions, FailAt: failure.at}
		handler, err := mountCustomerRoutes(http.NewServeMux(), db, schema, fault)
		if err != nil {
			t.Fatal(err)
		}
		testfixture.FavoriteCall(t, handler, "PUT", "/"+store, customer, add, 503, failure.code)
		if fault.Calls != failure.at {
			t.Fatalf("unexpected Identity verification count: %d, want %d", fault.Calls, failure.at)
		}
		count(store, failure.persisted)
		assertFavoriteState(t, call("GET", "/"+store, customer, ""), customer, store, failure.persisted == 1)
		assertFavoriteState(t, call("PUT", "/"+store, customer, remove), customer, store, false)
		count(store, 0)
	}

	// A read must not publish a private response after a failed final check.
	fault := &testfixture.CustomerIdentityFailure{Delegate: sessions, FailAt: 3}
	handler, err := mountCustomerRoutes(http.NewServeMux(), db, schema, fault)
	if err != nil {
		t.Fatal(err)
	}
	testfixture.FavoriteCall(t, handler, "GET", "", customer, "", 503, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE")
	assertFavoritePage(t, call("GET", "", customer, ""), customer, "")

	// Only disposable fixture rows are created; the shared cart seed is preserved.
	exec("INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) SELECT 'favorite-page-'||lpad(i::text,2,'0'),'merchant-a','sanaa','grocery','MARKETPLACE','Favorite fixture',true FROM generate_series(1,21) i")
	ids := make([]string, 21)
	for i := range ids {
		ids[i] = fmt.Sprintf("favorite-page-%02d", i+1)
		assertFavoriteState(t, call("PUT", "/"+ids[i], customer, add), customer, ids[i], true)
	}
	assertFavoritePage(t, call("GET", "", customer, ""), customer, ids[19], ids[:20]...)
	assertFavoritePage(t, call("GET", "?after="+ids[19], customer, ""), customer, "", ids[20])
	assertFavoritePage(t, call("GET", "?after="+ids[20], customer, ""), customer, "")

	sessions.SetRevoked(true)
	defer func() {
		sessions.SetRevoked(false)
	}()
	testfixture.FavoriteCall(t, h, "GET", "", customer, "", 401, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE")
	testfixture.FavoriteCall(t, h, "PUT", "/"+ids[0], customer, remove, 401, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE")
	sessions.SetRevoked(false)
	assertFavoriteState(t, call("GET", "/"+ids[0], customer, ""), customer, ids[0], true)
	count(ids[0], 1)
	assertFavoriteState(t, call("PUT", "/store-b", customer, add), customer, "store-b", true)
	assertFavoriteState(t, call("GET", "/store-b", customer, ""), customer, "store-b", true)
	assertFavoriteState(t, call("PUT", "/store-b", customer, remove), customer, "store-b", false)
	count("store-b", 0)
	exec("DELETE FROM " + schema + ".customer_favorite_stores WHERE actor_id='customer-a' AND store_id LIKE 'favorite-page-%'; DELETE FROM " + schema + ".stores WHERE id LIKE 'favorite-page-%'")
	t.Log("FAVORITE_OWNER_CONTRACT_PASS exact errors, private headers, persisted boundary failure, pagination, isolation and recovery")
}
