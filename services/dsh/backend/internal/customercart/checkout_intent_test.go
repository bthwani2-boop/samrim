package customercart

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

const intentSelection = `{"expectedCartVersion":1,"salesChannel":"DIRECT","recipientPurpose":"SELF","fulfillmentMode":"CUSTOMER_PICKUP"}`

type browserIntentResolver struct {
	testfixture.CustomerSession
	operation string
	admitted  bool
}

func (owner *browserIntentResolver) ResolveBrowserOwnerGrant(_ context.Context, _, operation string) (identityaccess.VerifiedActor, error) {
	owner.operation = operation
	if owner.admitted {
		return identityaccess.VerifiedActor{Subject: "customer-a", Role: identityaccess.CustomerRole}, nil
	}
	return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
}

func TestBrowserIntentGrantUsesMatchedOwnerOperation(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const path = "/v1/carts/store-a/checkout-intents"
	for _, tc := range []struct {
		method, path, body, operation string
		status                        int
	}{
		{"GET", path, "", "listCurrentCustomerCheckoutIntents", 503},
		{"GET", path + "/intent-test-01", "", "readCurrentCustomerCheckoutIntent", 503},
		{"POST", path + "/intent-test-01", intentSelection, "recordCurrentCustomerCheckoutIntent", 503},
		{"POST", "/v1/carts/store-a/checkout-review", intentSelection, "reviewCurrentCustomerCheckout", 503},
	} {
		t.Run(tc.method+tc.path, func(t *testing.T) {
			owner := &browserIntentResolver{admitted: tc.status == 400 && tc.operation == "saveCurrentCustomerAddress"}
			h, err := mountCustomerRoutes(http.NewServeMux(), db, "dsh_test_checkout", owner)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			if tc.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 91))
			req.Header.Set("X-Bthwani-Owner-Operation", "listCurrentCustomerCarts")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.status || owner.operation != tc.operation {
				t.Fatalf("status %d, operation %q, want %d and %q", rec.Code, owner.operation, tc.status, tc.operation)
			}
		})
	}
}

func intentRequest(h http.Handler, method, store, operation, actor, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "/v1/carts/"+store+"/checkout-intents/"+operation, bytes.NewBufferString(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if actor != "" {
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(actor))
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestCheckoutIntentAdmission(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	h, err := mountCustomerRoutes(http.NewServeMux(), db, "dsh_test_checkout", &testfixture.CustomerSession{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, method, operation, actor, body string
		status                               int
	}{
		{"write requires Identity", "POST", "intent-test-01", "", intentSelection, 401},
		{"read requires Identity", "GET", "intent-test-01", "", "", 401},
		{"merchant cannot write", "POST", "intent-test-01", "merchant-a", intentSelection, 403},
		{"merchant cannot read", "GET", "intent-test-01", "merchant-a", "", 403},
		{"invalid operation", "POST", "short", "customer-a", intentSelection, 400},
		{"no client total", "POST", "intent-test-01", "customer-a", strings.Replace(intentSelection, "{", "{\"totalYer\":1,", 1), 400},
		{"read body denied", "GET", "intent-test-01", "customer-a", "{}", 400},
		{"no database fallback", "POST", "intent-test-01", "customer-a", intentSelection, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := intentRequest(h, tc.method, "store-a", tc.operation, tc.actor, tc.body)
			if r.Code != tc.status || r.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("got %d want %d: %s", r.Code, tc.status, r.Body.String())
			}
		})
	}
}

func verifyCheckoutIntentOnPostgres(t *testing.T, ctx context.Context, db *sql.DB, schema string, h http.Handler) {
	t.Helper()
	const operation = "checkout-intent-proof-01"
	read := func(actor string) *httptest.ResponseRecorder {
		return intentRequest(h, "GET", "store-a", operation, actor, "")
	}
	if r := read("customer-a"); r.Code != 404 {
		t.Fatalf("unknown intent: %d %s", r.Code, r.Body.String())
	}
	var first map[string]any
	r := intentRequest(h, "POST", "store-a", operation, "customer-a", intentSelection)
	if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &first) != nil || first["actorId"] != "customer-a" ||
		first["storeId"] != "store-a" || first["operationId"] != operation || first["status"] != "INTENT_RECORDED" ||
		first["cartVersion"] != float64(1) || first["checkoutId"] == nil {
		t.Fatalf("bad intent: %d %s", r.Code, r.Body.String())
	}
	if len(first) != 9 {
		t.Fatalf("unexpected receipt fields: %v", first)
	}
	checkout := first["checkoutId"].(string)
	// The same logical command survives both concurrent retries and a new HTTP request.
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			rec := intentRequest(h, "POST", "store-a", operation, "customer-a", intentSelection)
			if rec.Code != 200 || rec.Body.String() != r.Body.String() {
				t.Errorf("replay changed receipt: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
	wg.Wait()
	if replay := read("customer-a"); replay.Code != 200 || replay.Body.String() != r.Body.String() {
		t.Fatalf("readback changed receipt: %d %s", replay.Code, replay.Body.String())
	}
	if foreign := read("customer-b"); foreign.Code != 404 {
		t.Fatalf("foreign intent exposed: %d", foreign.Code)
	}
	if changed := intentRequest(h, "POST", "store-a", operation, "customer-a", strings.Replace(intentSelection, "DIRECT", "MARKETPLACE", 1)); changed.Code != 409 {
		t.Fatalf("changed payload admitted: %d %s", changed.Code, changed.Body.String())
	}
	if changed := intentRequest(h, "POST", "store-b", operation, "customer-a", intentSelection); changed.Code != 409 {
		t.Fatalf("changed Store admitted: %d %s", changed.Code, changed.Body.String())
	}
	if stale := intentRequest(h, "POST", "store-a", "checkout-intent-stale", "customer-a", strings.Replace(intentSelection, "Version\":1", "Version\":2", 1)); stale.Code != 409 {
		t.Fatalf("stale cart admitted: %d %s", stale.Code, stale.Body.String())
	}
	// Competing first writes for a second operation must converge on exactly
	// one globally unique Checkout ID, even when a serialization retry is needed.
	const raced = "checkout-intent-race"
	for range 8 {
		wg.Go(func() {
			rec := intentRequest(h, "POST", "store-a", raced, "customer-a", intentSelection)
			if rec.Code != 200 && rec.Code != 503 {
				t.Errorf("unexpected race result: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
	wg.Wait()
	recovered := intentRequest(h, "GET", "store-a", raced, "customer-a", "")
	var second map[string]any
	if recovered.Code != 200 || json.Unmarshal(recovered.Body.Bytes(), &second) != nil || second["checkoutId"] == checkout {
		t.Fatalf("raced operation not recovered: %d %s", recovered.Code, recovered.Body.String())
	}
	// A response can be lost after commit. Recover the same operation without
	// storing the recipient's raw contact or issuing another Checkout ID.
	const lostOperation = "checkout-intent-lost"
	other := `{"expectedCartVersion":1,"salesChannel":"DIRECT","recipientPurpose":"OTHER","fulfillmentMode":"CUSTOMER_PICKUP","recipientName":"Synthetic recipient","recipientPhone":"+967700000001"}`
	lost := &closedAck{header: make(http.Header)}
	req := httptest.NewRequest("POST", "/v1/carts/store-a/checkout-intents/"+lostOperation, strings.NewReader(other))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("customer-a"))
	h.ServeHTTP(lost, req)
	if lost.status != 200 {
		t.Fatalf("lost intent response did not commit: %d", lost.status)
	}
	lostRead := intentRequest(h, "GET", "store-a", lostOperation, "customer-a", "")
	if lostRead.Code != 200 || strings.Contains(lostRead.Body.String(), "Synthetic recipient") || strings.Contains(lostRead.Body.String(), "+967700000001") {
		t.Fatalf("private receipt absent or contact leaked: %d", lostRead.Code)
	}
	if again := intentRequest(h, "POST", "store-a", lostOperation, "customer-a", other); again.Code != 200 || again.Body.String() != lostRead.Body.String() {
		t.Fatalf("lost receipt changed: %d %s", again.Code, again.Body.String())
	}
	if changed := intentRequest(h, "POST", "store-a", lostOperation, "customer-a", strings.Replace(other, "+967700000001", "+967700000002", 1)); changed.Code != 409 {
		t.Fatalf("changed recipient admitted: %d", changed.Code)
	}
	for _, query := range []string{
		"UPDATE " + schema + ".checkout_intents SET cart_version=2 WHERE operation_id=$1",
		"DELETE FROM " + schema + ".checkout_intents WHERE operation_id=$1",
	} {
		if _, err := db.ExecContext(ctx, query, operation); err == nil {
			t.Fatal("immutable intent could be rewritten")
		}
	}
	var privateRow string
	if err := db.QueryRowContext(ctx, "SELECT to_jsonb(i)::text FROM "+schema+".checkout_intents i WHERE actor_id='customer-a' AND operation_id=$1", lostOperation).Scan(&privateRow); err != nil ||
		strings.Contains(privateRow, "Synthetic recipient") || strings.Contains(privateRow, "+967700000001") {
		t.Fatal("raw recipient contact persisted in pre-quote intent")
	}

	var count int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".checkout_intents WHERE actor_id='customer-a'").Scan(&count); err != nil || count != 3 {
		t.Fatalf("durable intent count: %d %v", count, err)
	}
	var stored string
	if err := db.QueryRowContext(ctx, "SELECT checkout_id FROM "+schema+".checkout_intents WHERE actor_id='customer-a' AND operation_id=$1", operation).Scan(&stored); err != nil || stored != checkout {
		t.Fatalf("durable identity mismatch: %s %v", stored, err)
	}
	verifyCheckoutIntentDirectory(t, h)
}

func TestCheckoutIntentDirectoryAdmission(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	h, err := mountCustomerRoutes(http.NewServeMux(), db, "dsh_test_checkout", &testfixture.CustomerSession{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		suffix, actor, body string
		status              int
	}{
		{"", "", "", 401}, {"", "merchant-a", "", 403}, {"", "customer-a", "", 503},
		{"?after=short", "customer-a", "", 400}, {"?after=", "customer-a", "", 400},
		{"?after=operation-a&after=operation-b", "customer-a", "", 400},
		{"?actorId=customer-b", "customer-a", "", 400},
		{"?after=operation-a&storeId=store-b", "customer-a", "", 400},
		{"?", "customer-a", "", 400}, {"", "customer-a", "{}", 400},
	} {
		req := httptest.NewRequest("GET", "/v1/carts/store-a/checkout-intents"+tc.suffix, strings.NewReader(tc.body))
		if tc.actor != "" {
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.actor))
		}
		r := httptest.NewRecorder()
		h.ServeHTTP(r, req)
		if r.Code != tc.status || r.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%+v: %d %s", tc, r.Code, r.Body.String())
		}
	}
}

func verifyCheckoutIntentDirectory(t *testing.T, h http.Handler) {
	t.Helper()
	for i := range 21 {
		r := intentRequest(h, "POST", "store-a", fmt.Sprintf("directory-proof-%02d", i), "customer-a", intentSelection)
		if r.Code != 200 {
			t.Fatalf("seed intent through owner: %d %s", r.Code, r.Body.String())
		}
	}
	page := func(actor, store, suffix string) checkoutIntentPage {
		t.Helper()
		req := httptest.NewRequest("GET", "/v1/carts/"+store+"/checkout-intents"+suffix, nil)
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(actor))
		r := httptest.NewRecorder()
		h.ServeHTTP(r, req)
		var result checkoutIntentPage
		if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &result) != nil || result.ActorID != actor || result.StoreID != store || result.Intents == nil {
			t.Fatalf("invalid directory: %d %s", r.Code, r.Body.String())
		}
		if strings.Contains(r.Body.String(), "request_hash") || strings.Contains(r.Body.String(), "recipientPhone") {
			t.Fatal("private fields leaked")
		}
		return result
	}
	a := page("customer-a", "store-a", "?after=directory-proof-00")
	if len(a.Intents) != 20 || a.Intents[0].OperationID != "directory-proof-01" || a.Intents[19].OperationID != "directory-proof-20" || a.NextCursor != "" {
		t.Fatalf("exclusive directory cursor incorrect: %+v", a)
	}
	first := page("customer-a", "store-a", "")
	if len(first.Intents) != 20 || first.NextCursor != first.Intents[19].OperationID {
		t.Fatal("directory missing continuation")
	}
	next := page("customer-a", "store-a", "?after="+first.NextCursor)
	if len(next.Intents) != 4 || next.NextCursor != "" {
		t.Fatalf("remaining page: %+v", next)
	}
	seen := map[string]bool{}
	for _, item := range append(first.Intents, next.Intents...) {
		if item.ActorID != "customer-a" || item.StoreID != "store-a" || seen[item.CheckoutID] {
			t.Fatal("scope or cardinality violation")
		}
		seen[item.CheckoutID] = true
	}
	for _, result := range []checkoutIntentPage{page("customer-b", "store-a", ""), page("customer-a", "store-b", "")} {
		if len(result.Intents) != 0 || result.NextCursor != "" {
			t.Fatal("foreign scope exposed")
		}
	}
}

func TestBrowserCustomerCommerceGrantRouteSelection(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	addressBody, _ := json.Marshal(testfixture.CustomerAddressInput())
	for _, tc := range []struct {
		method, path, body, operation string
		status                        int
	}{
		{"GET", "/v1/addresses", "", "listCurrentCustomerAddresses", 503},
		{"GET", "/v1/addresses/" + testfixture.CustomerAddressID, "", "getCurrentCustomerAddress", 503},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, string(addressBody), "saveCurrentCustomerAddress", 503},
		{"GET", "/v1/carts/store-a/serviceability?addressId=" + testfixture.CustomerAddressID, "", "evaluateCurrentCustomerDeliveryAddress", 503},
		{"POST", "/v1/carts/store-a/checkout-review", intentSelection, "reviewCurrentCustomerCheckout", 503},
		{"GET", "/v1/customers/me/multi-store-checkouts/compose-test-01", "", "readCurrentCustomerCheckoutComposition", 503},
		{"POST", "/v1/customers/me/multi-store-checkouts/compose-test-01", "{\"children\":[{\"storeId\":\"store-a\",\"operationId\":\"intent-test-01\"},{\"storeId\":\"store-b\",\"operationId\":\"intent-test-02\"}]}", "recordCurrentCustomerCheckoutComposition", 503},
		{"GET", "/v1/customers/me/favorite-stores", "", "listCurrentCustomerFavoriteStores", 503},
		{"GET", "/v1/customers/me/favorite-stores/store-a", "", "getCurrentCustomerFavoriteStore", 503},
		{"PUT", "/v1/customers/me/favorite-stores/store-a", "{\"favorite\":true}", "setCurrentCustomerFavoriteStore", 503},
		{"GET", "/v1/addresses?actorId=foreign", "", "", 400},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, "{\"actorId\":\"foreign\"}", "", 400},
		{"GET", "/v1/carts/store-a/serviceability?addressId=foreign", "", "", 400},
		{"POST", "/v1/customers/me/multi-store-checkouts/compose-test-01", "{\"children\":[]}", "", 400},
	} {
		t.Run(tc.method+tc.path+tc.body, func(t *testing.T) {
			owner := &browserIntentResolver{}
			h, err := mountCustomerRoutes(http.NewServeMux(), db, "dsh_test_checkout", owner)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			if tc.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 91))
			req.Header.Set("X-Bthwani-Owner-Operation", "recordCurrentCustomerCheckoutIntent")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.status || owner.operation != tc.operation {
				t.Fatalf("status=%d operation=%q want %d %q: %s", rec.Code, owner.operation, tc.status, tc.operation, rec.Body.String())
			}
		})
	}
}
