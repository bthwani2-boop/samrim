package customercart

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

const compositionPath = "/v1/customers/me/multi-store-checkouts/"
const compositionSelection = "{\"children\":[{\"storeId\":\"store-b\",\"operationId\":\"multi-child-b\"},{\"storeId\":\"store-a\",\"operationId\":\"multi-child-a\"}]}"

func compositionRequest(h http.Handler, method, operation, actor, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, compositionPath+operation, strings.NewReader(body))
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

func TestCheckoutCompositionAdmission(t *testing.T) {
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
		method, operation, actor, body string
		status                         int
	}{
		{"POST", "multi-parent-1", "", compositionSelection, 401},
		{"POST", "multi-parent-1", "merchant-a", compositionSelection, 403},
		{"POST", "multi-parent-1", "customer-a", compositionSelection, 503},
		{"GET", "multi-parent-1", "customer-a", "", 503},
		{"GET", "multi-parent-1", "", "", 401},
		{"GET", "multi-parent-1", "merchant-a", "", 403},
		{"GET", "multi-parent-1", "customer-a", "{}", 400},
		{"GET", "multi-parent-1?actorId=other", "customer-a", "", 400},
		{"POST", "short", "customer-a", compositionSelection, 400},
		{"POST", "multi-parent-1", "customer-a", "{\"children\":[]}", 400},
		{"POST", "multi-parent-1", "customer-a", "{\"children\":null}", 400},
		{"POST", "multi-parent-1", "customer-a", strings.Replace(compositionSelection, "store-b", "store-a", 1), 400},
		{"POST", "multi-parent-1", "customer-a", strings.Replace(compositionSelection, "multi-child-b", "multi-child-a", 1), 400},
		{"POST", "multi-parent-1", "customer-a", strings.Replace(compositionSelection, "multi-child-b", "short", 1), 400},
		{"POST", "multi-parent-1", "customer-a", strings.Replace(compositionSelection, "store-b", "store/b", 1), 400},
		{"POST", "multi-parent-1", "customer-a", strings.Replace(compositionSelection, "{\"children\"", "{\"totalYer\":1,\"children\"", 1), 400},
	} {
		r := compositionRequest(h, tc.method, tc.operation, tc.actor, tc.body)
		if r.Code != tc.status || r.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%+v: %d %s", tc, r.Code, r.Body.String())
		}
	}
}

func verifyCheckoutComposition(t *testing.T, ctx context.Context, db *sql.DB, schema string) {
	t.Helper()
	// Separate synthetic actor, no mutation of other fixture carts.
	h, err := mountCustomerRoutes(http.NewServeMux(), db, schema, actorAdmissionIdentity{subject: "multi-proof-customer"})
	if err != nil {
		t.Fatal(err)
	}
	for _, store := range []string{"store-a", "store-b"} {
		code, body := runCart(t, h, "PUT", store, "customer-a", map[string]any{"operationId": "multi-cart-" + store, "expectedVersion": 0, "lines": []map[string]any{{"offerId": "offer-" + store[len(store)-1:], "quantity": 1}}})
		assertCartStatus(t, code, 200, body)
	}
	const operation = "multi-parent-proof"
	for _, store := range []string{"store-a", "store-b"} {
		if store == "store-b" {
			// A missing child produces a conflict, not a durable rejection.
			// The identical operation can succeed after its child is recorded.
			r := compositionRequest(h, "POST", operation, "customer-a", compositionSelection)
			if r.Code != 409 || !strings.Contains(r.Body.String(), "CHECKOUT_COMPOSITION_CONFLICT") {
				t.Fatalf("missing child conflict: %d %s", r.Code, r.Body.String())
			}
			if absent := compositionRequest(h, "GET", operation, "customer-a", ""); absent.Code != 404 {
				t.Fatalf("rejected attempt unexpectedly persisted: %d %s", absent.Code, absent.Body.String())
			}
		}
		r := intentRequest(h, "POST", store, "multi-child-"+store[len(store)-1:], "customer-a", intentSelection)
		if r.Code != 200 {
			t.Fatalf("child intent %s: %d %s", store, r.Code, r.Body.String())
		}
	}
	foreign, err := mountCustomerRoutes(http.NewServeMux(), db, schema, actorAdmissionIdentity{subject: "multi-proof-foreign"})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		h        http.Handler
		op, body string
		status   int
	}{
		{h, "multi-missing-child", strings.Replace(compositionSelection, "multi-child-b", "missing-child", 1), 409},
		{foreign, operation, compositionSelection, 409},
	} {
		r := compositionRequest(tc.h, "POST", tc.op, "customer-a", tc.body)
		if r.Code != tc.status {
			t.Fatalf("unexpected admission: %d %s", r.Code, r.Body.String())
		}
	}
	if r := compositionRequest(h, "GET", operation, "customer-a", ""); r.Code != 404 {
		t.Fatalf("not found: %d", r.Code)
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			r := compositionRequest(h, "POST", operation, "customer-a", compositionSelection)
			if r.Code != 200 && r.Code != 503 {
				t.Errorf("concurrent first write: %d %s", r.Code, r.Body.String())
			}
		})
	}
	wg.Wait()
	r := compositionRequest(h, "GET", operation, "customer-a", "")
	var receipt checkoutComposition
	if r.Code != 200 || json.Unmarshal(r.Body.Bytes(), &receipt) != nil || receipt.ActorID != "multi-proof-customer" ||
		receipt.OperationID != operation || receipt.Status != "COMPOSITION_RECORDED" || len(receipt.Children) != 2 ||
		receipt.Children[0].StoreID != "store-a" || receipt.Children[1].StoreID != "store-b" ||
		receipt.Children[0].CheckoutID == receipt.Children[1].CheckoutID {
		t.Fatalf("composition readback: %d %s", r.Code, r.Body.String())
	}
	reversed := "{\"children\":[{\"storeId\":\"store-a\",\"operationId\":\"multi-child-a\"},{\"storeId\":\"store-b\",\"operationId\":\"multi-child-b\"}]}"
	if replay := compositionRequest(h, "POST", operation, "customer-a", reversed); replay.Code != 200 || replay.Body.String() != r.Body.String() {
		t.Fatalf("replay: %d %s", replay.Code, replay.Body.String())
	}
	for _, tc := range []struct {
		h                http.Handler
		method, op, body string
		status           int
	}{
		{h, "POST", operation, strings.Replace(compositionSelection, "multi-child-b", "another-child", 1), 409},
		{h, "POST", "other-parent-proof", compositionSelection, 409},
		{foreign, "GET", operation, "", 404},
	} {
		result := compositionRequest(tc.h, tc.method, tc.op, "customer-a", tc.body)
		if result.Code != tc.status {
			t.Fatalf("scope/conflict: %d %s", result.Code, result.Body.String())
		}
	}
	var parents, children int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".checkout_compositions WHERE actor_id='multi-proof-customer'").Scan(&parents); err != nil || parents != 1 {
		t.Fatalf("parent cardinality: %d %v", parents, err)
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".checkout_composition_children WHERE actor_id='multi-proof-customer'").Scan(&children); err != nil || children != 2 {
		t.Fatalf("child cardinality: %d %v", children, err)
	}
	for _, query := range []string{
		"UPDATE " + schema + ".checkout_compositions SET child_count=3 WHERE parent_checkout_id=$1",
		"DELETE FROM " + schema + ".checkout_composition_children WHERE parent_checkout_id=$1",
	} {
		if _, err = db.ExecContext(ctx, query, receipt.ParentCheckoutID); err == nil {
			t.Fatal("immutable composition rewritten")
		}
	}
	// An incomplete parent must not survive a durable commit, even outside HTTP.
	_, err = db.ExecContext(ctx, "INSERT INTO "+schema+".checkout_compositions(parent_checkout_id,actor_id,operation_id,child_count) VALUES('multi-checkout-00000000000000000000000000000000','multi-proof-customer','incomplete-parent',2)")
	if err == nil {
		t.Fatal("incomplete composition committed")
	}
}
