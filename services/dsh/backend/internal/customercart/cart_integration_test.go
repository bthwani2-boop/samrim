package customercart

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/discovery"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	"github.com/lib/pq"
)

// Simulate a response that disappears only after the transaction committed.
type closedAck struct {
	header http.Header
	status int
}

func (w *closedAck) Header() http.Header    { return w.header }
func (w *closedAck) WriteHeader(status int) { w.status = status }
func (w *closedAck) Write(_ []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	return 0, io.ErrClosedPipe
}

type testSession struct {
	mu      sync.Mutex
	revoked bool
}

func (s *testSession) ResolveCurrentSession(_ context.Context, token string) (identityaccess.VerifiedActor, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.revoked {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	switch token {
	case cartTestBearer("customer-a"):
		return identityaccess.VerifiedActor{Subject: "customer-a", Role: identityaccess.CustomerRole}, nil
	case cartTestBearer("customer-b"):
		return identityaccess.VerifiedActor{Subject: "customer-b", Role: identityaccess.CustomerRole}, nil
	case cartTestBearer("merchant-a"):
		return identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, nil
	default:
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
}
func jsonCartRequest(t *testing.T, method, store, token string, body any) *http.Request {
	t.Helper()
	var reader io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		reader = bytes.NewReader(b)
	}
	request := httptest.NewRequest(method, "/v1/carts/"+store, reader)
	if body != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		// Production uses a canonical 32-byte opaque bearer, never a client actor.
		request.Header.Set("Authorization", "Bearer "+cartTestBearer(token))
	}
	request.Header.Set("X-Actor-ID", "customer-b")
	return request
}
func cartTestBearer(key string) string {
	switch key {
	case "customer-a":
		return "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA"
	case "customer-b":
		return "AgMEBQYHCAkKCwwNDg8QERITFBUWFxgZGhscHR4fICE"
	case "merchant-a":
		return "AwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISI"
	default:
		return ""
	}
}
func runCart(t *testing.T, h http.Handler, method, store, token string, body any) (int, []byte) {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, jsonCartRequest(t, method, store, token, body))
	return rec.Code, rec.Body.Bytes()
}
func runEstimate(t *testing.T, h http.Handler, store, token string, version int64) (int, []byte) {
	t.Helper()
	request := jsonCartRequest(t, http.MethodGet, store, token, nil)
	request.URL.Path += "/merchandise-estimate"
	request.URL.RawQuery = "expectedVersion=" + strconv.FormatInt(version, 10)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, request)
	return rec.Code, rec.Body.Bytes()
}

func assertCartStatus(t *testing.T, got, want int, body []byte) {
	t.Helper()
	if got != want {
		t.Fatalf("Customer Cart HTTP %d expected %d: %s", got, want, body)
	}
}

type decisionSession struct {
	testSession
	calls   int
	current identityaccess.VerifiedActor
	failure error
}

func (s *decisionSession) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	s.calls++
	if s.calls > 1 {
		return s.current, s.failure
	}
	return s.testSession.ResolveCurrentSession(ctx, token)
}

func verifyPrivateDecisions(t *testing.T, ctx context.Context, db *sql.DB, schema string) {
	t.Helper()
	const pickup = `{"expectedCartVersion":2,"salesChannel":"DIRECT","recipientPurpose":"SELF","fulfillmentMode":"CUSTOMER_PICKUP"}`
	const missingAddress = `{"expectedCartVersion":1,"salesChannel":"DIRECT","recipientPurpose":"SELF","fulfillmentMode":"BTHWANI_CAPTAIN","addressId":"addr-000000000000000000000000000000ee","expectedAddressVersion":1}`
	const staleCart = `{"operationId":"cart-denial-probe-01","expectedVersion":0,"lines":[]}`
	const crossStore = `{"operationId":"cart-denial-probe-02","expectedVersion":1,"lines":[{"offerId":"offer-b","quantity":1}]}`
	const addressConflict = `{"cityId":"sanaa","label":"Synthetic","details":"Synthetic detail","latitude":15.3,"longitude":44.2,"expectedVersion":1}`
	const missingCity = `{"cityId":"unknown-city","label":"Synthetic","details":"Synthetic detail","latitude":15.3,"longitude":44.2,"expectedVersion":0}`
	original := identityaccess.VerifiedActor{Subject: "customer-a", Role: identityaccess.CustomerRole}
	type counts struct{ version, commands, lines, addresses, favorites int }
	readCounts := func() counts {
		var result counts
		err := db.QueryRowContext(ctx, "SELECT (SELECT version FROM "+schema+".customer_carts WHERE actor_id='customer-a' AND store_id='store-a'),(SELECT count(*) FROM "+schema+".customer_cart_commands),(SELECT count(*) FROM "+schema+".customer_cart_lines),(SELECT count(*) FROM "+schema+".customer_addresses),(SELECT count(*) FROM "+schema+".customer_favorite_stores)").Scan(&result.version, &result.commands, &result.lines, &result.addresses, &result.favorites)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	before := readCounts()
	for _, route := range []struct {
		name, method, path, body, code string
		status                         int
	}{
		{"estimate stale", "GET", "/v1/carts/store-a/merchandise-estimate?expectedVersion=2", "", "CART_VERSION_CONFLICT", 409},
		{"checkout stale", "POST", "/v1/carts/store-a/checkout-review", pickup, "CART_VERSION_CONFLICT", 409},
		{"checkout unavailable address", "POST", "/v1/carts/store-a/checkout-review", missingAddress, "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE", 409},
		{"cart stale", "PUT", "/v1/carts/store-a", staleCart, "CART_VERSION_OR_OPERATION_CONFLICT", 409},
		{"cart unavailable offer", "PUT", "/v1/carts/store-a", crossStore, "STORE_OR_OFFER_NOT_AVAILABLE", 404},
		{"address stale", "PUT", "/v1/addresses/addr-000000000000000000000000000000ee", addressConflict, "ADDRESS_VERSION_CONFLICT", 409},
		{"address unavailable city", "PUT", "/v1/addresses/addr-000000000000000000000000000000ee", missingCity, "CITY_UNAVAILABLE", 404},
		{"favorite unavailable", "PUT", "/v1/customers/me/favorite-stores/store-missing", `{"favorite":true}`, "STORE_UNAVAILABLE", 404},
	} {
		for _, auth := range []struct {
			name    string
			actor   identityaccess.VerifiedActor
			failure error
			status  int
		}{
			{"same", original, nil, 0},
			{"revoked", identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized, 401},
			{"switched", identityaccess.VerifiedActor{Subject: "customer-b", Role: identityaccess.CustomerRole}, nil, 401},
			{"wrong role", identityaccess.VerifiedActor{Subject: "customer-a", Role: identityaccess.MerchantRole}, nil, 403},
			{"unavailable", identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable, 503},
		} {
			t.Run(route.name+"/"+auth.name, func(t *testing.T) {
				identity := &decisionSession{current: auth.actor, failure: auth.failure}
				handler, err := mountCustomerRoutes(http.NewServeMux(), db, schema, identity)
				if err != nil {
					t.Fatal(err)
				}
				var body []byte
				if route.body != "" {
					body = []byte(route.body)
				}
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, addressRequest(route.method, route.path, "customer-a", body))
				want, code := auth.status, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"
				if want == 0 {
					want, code = route.status, route.code
				}
				var actual map[string]string
				if w.Code != want || identity.calls != 2 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &actual) != nil || len(actual) != 1 || actual["error"] != code {
					t.Errorf("decision status=%d calls=%d body=%s want=%d %s", w.Code, identity.calls, w.Body.String(), want, code)
				}
				if after := readCounts(); after != before {
					t.Fatalf("refused decision changed durable state: before=%+v after=%+v", before, after)
				}
			})
		}
	}
}

func TestRealCustomerCartPostgres(t *testing.T) {
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || os.Getenv("DSH_CART_CI_TEST") != "true" {
		t.Skip("NOT_RUN: requires fresh isolated PostgreSQL Customer Cart owner stage")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	password := os.Getenv("BTHWANI_CI_DISPOSABLE_PASSWORD")
	if !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(password) {
		t.Fatal("Customer Cart requires an ephemeral CI credential")
	}
	prefix := "postgres://bthwani_dsh_regression_owner:" + password + "@127.0.0.1:5432/"
	const suffix = "?sslmode=disable"
	dsn := prefix + "bthwani_dsh_regression_test" + suffix
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var admitted bool
	if err = db.QueryRowContext(ctx, `SELECT current_database()='bthwani_dsh_regression_test'
		AND current_user='bthwani_dsh_regression_owner' AND session_user=current_user
		AND pg_catalog.inet_server_addr()='127.0.0.1'::inet
		AND d.datdba=r.oid AND r.rolcanlogin
		AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
		FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON d.datname=current_database()
		WHERE r.rolname=current_user`).Scan(&admitted); err != nil || !admitted {
		t.Fatal("Customer Cart fixture requires its disposable non-elevated owner")
	}
	const schema = "dsh_test_cart_ci"
	root := "/agent02/services/dsh/database/schema"
	if err := customeraccess.VerifyRuntime(ctx, db, schema); err == nil || strings.Count(err.Error(), "checkout_intents:missing") != 1 {
		t.Fatalf("Customer Cart did not identify the missing baseline: %v", err)
	}
	if err = ownerbootstrap.BootstrapFresh(ctx, db, schema, root); err != nil {
		t.Fatalf("reviewed DSH owner baseline: %v", err)
	}
	if err := customeraccess.VerifyRuntime(ctx, db, schema); err != nil {
		t.Fatalf("Customer Cart rejected the fresh owner baseline: %v", err)
	}
	for _, privilege := range []string{
		"INSERT ON dsh_test_cart_ci.checkout_compositions",
		"SELECT ON dsh_test_cart_ci.order_transitions",
		"SELECT ON dsh_test_cart_ci.variants",
		"SELECT ON dsh_test_cart_ci.store_operational_weekly_hours",
		"EXECUTE ON FUNCTION dsh_test_cart_ci.valid_actor_id(text)",
	} {
		if _, err := db.ExecContext(ctx, "REVOKE "+privilege+" FROM CURRENT_USER"); err != nil {
			t.Fatal(err)
		}
		if err := customeraccess.VerifyRuntime(ctx, db, schema); err == nil {
			t.Fatalf("Customer Cart admitted without %s", privilege)
		} else if privilege == "SELECT ON dsh_test_cart_ci.order_transitions" && !strings.Contains(err.Error(), "order_transitions:SELECT") {
			t.Fatalf("Customer Cart did not identify the missing grant: %v", err)
		}
		if _, err := db.ExecContext(ctx, "GRANT "+privilege+" TO CURRENT_USER"); err != nil {
			t.Fatal(err)
		}
		if err := customeraccess.VerifyRuntime(ctx, db, schema); err != nil {
			t.Fatalf("Customer Cart did not recover after restoring %s: %v", privilege, err)
		}
	}
	statements := []string{
		"INSERT INTO " + schema + ".service_cities(id,active) VALUES ('sanaa',true)",
		"INSERT INTO " + schema + ".verticals(id,active) VALUES ('grocery',true)",
		"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES ('store-a','merchant-a','sanaa','grocery','MARKETPLACE','Test Store',true),('store-b','merchant-a','sanaa','grocery','DIRECT','Other Store',true)",
		"INSERT INTO " + schema + ".products(id,store_id,name,active) VALUES ('product-a','store-a','Test Product',true),('product-b','store-b','Other Product',true)",
		"INSERT INTO " + schema + ".variants(id,product_id,sellable,required_attributes_valid) VALUES ('variant-a','product-a',true,true),('variant-b','product-b',true,true)",
		"INSERT INTO " + schema + ".offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units) VALUES ('offer-a','store-a','product-a','variant-a',true,true,550,10),('offer-b','store-b','product-b','variant-b',true,true,999,10)",
	}
	for _, query := range statements {
		if _, err = db.ExecContext(ctx, query); err != nil {
			t.Fatalf("seed error: %v query=%s", err, query)
		}
	}
	t.Run("FulfillmentPolicyOwnerReadback", func(t *testing.T) { verifyFulfillmentPolicyOnPostgres(t, ctx, db, schema) })
	t.Run("OrderPreparationPersistence", func(t *testing.T) { verifyOrderPreparationPersistence(t, ctx, db, schema) })
	sessions := &testSession{}
	handler, err := mountCustomerRoutes(http.NewServeMux(), db, schema, sessions)
	if err != nil {
		t.Fatal(err)
	}
	t.Run("MissingStoreRejectsWithoutDraftOrCommand", func(t *testing.T) {
		for _, lines := range [][]map[string]any{
			{},
			{{"offerId": "offer-a", "quantity": 1}},
		} {
			input := map[string]any{"operationId": "missing-store-cart", "expectedVersion": 0, "lines": lines}
			status, body := runCart(t, handler, "PUT", "store-missing", "customer-a", input)
			if status != http.StatusNotFound || !strings.Contains(string(body), "STORE_OR_OFFER_NOT_AVAILABLE") {
				t.Errorf("missing Store must be a definitive rejection, got %d: %s", status, body)
			}
		}
		var count int
		err := db.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM "+schema+".customer_carts WHERE store_id='store-missing')+(SELECT count(*) FROM "+schema+".customer_cart_commands WHERE store_id='store-missing')+(SELECT count(*) FROM "+schema+".customer_cart_lines WHERE store_id='store-missing')").Scan(&count)
		if err != nil || count != 0 {
			t.Fatalf("missing Store changed durable state: %d, %v", count, err)
		}
	})
	t.Run("CustomerFavoritesOwnerReadback", func(t *testing.T) {
		verifyFavoritesOnRealPostgres(t, ctx, db, schema, handler, sessions)
	})
	t.Run("CustomerAddressesOwnerReadback", func(t *testing.T) {
		verifyAddressesOnRealPostgres(t, ctx, db, schema, handler, sessions)
	})
	t.Run("DeliveryServiceabilityOwnerReadback", func(t *testing.T) {
		verifyServiceabilityOnRealPostgres(t, ctx, db, schema, handler, sessions)
	})
	// The CI runner creates this separate disposable boundary fixture.
	// A DSH-looking schema name must not authorize Cart access there.
	boundaryDSN := prefix + "bthwani_dsh_boundary_fixture" + suffix
	boundaryDB, boundaryErr := sql.Open("postgres", boundaryDSN)
	if boundaryErr != nil {
		t.Fatal(boundaryErr)
	}
	defer boundaryDB.Close()
	var boundaryReady bool
	if err := boundaryDB.QueryRowContext(ctx, `SELECT current_database()='bthwani_dsh_boundary_fixture'
		AND current_user='bthwani_dsh_regression_owner' AND session_user=current_user
		AND pg_catalog.to_regclass('dsh_test_seed_boundary.customer_carts') IS NOT NULL`).Scan(&boundaryReady); err != nil || !boundaryReady {
		t.Fatal("Customer Cart requires a real alternate database fixture")
	}
	boundaryHandler, boundaryErr := mountCustomerRoutes(http.NewServeMux(), boundaryDB, "dsh_test_seed_boundary", sessions)
	if boundaryErr != nil {
		t.Fatal(boundaryErr)
	}
	boundaryStatus, boundaryBody := runCart(t, boundaryHandler, "GET", "store-a", "customer-a", nil)
	assertCartStatus(t, boundaryStatus, 503, boundaryBody)
	if _, err = mountCustomerRoutes(http.NewServeMux(), db, "public", sessions); err == nil {
		t.Fatal("cart admitted unisolated schema")
	}
	for _, c := range []struct {
		method, store, token string
		status               int
	}{
		{"GET", "store-a", "", 401},
		{"PUT", "store-a", "", 400}, // missing JSON body
		{"GET", "store-a", "merchant-a", 403},
		{"GET", "store-a", "customer-b", 200},
		{"GET", "invalid!", "customer-a", 400},
	} {
		status, body := runCart(t, handler, c.method, c.store, c.token, nil)
		assertCartStatus(t, status, c.status, body)
	}
	input := map[string]any{"operationId": "cart-create-0001", "expectedVersion": 0,
		"lines": []map[string]any{{"offerId": "offer-a", "quantity": 2}}}
	status, body := runCart(t, handler, "PUT", "store-a", "customer-a", input)
	assertCartStatus(t, status, 200, body)
	var first ChangeResult
	if err = json.Unmarshal(body, &first); err != nil {
		t.Fatal(err)
	}
	if first.Replay || first.Cart.Version != 1 || first.Cart.ActorID != "customer-a" ||
		len(first.Cart.Lines) != 1 || first.Cart.Lines[0].PreviewUnitYER != "550" ||
		first.Cart.Lines[0].Quantity != 2 || !first.Cart.Lines[0].PreviewAvailable {
		t.Fatalf("invalid Cart owner result: %s", body)
	}
	t.Run("SharedCustomerOfferDecision", func(t *testing.T) {
		owner, err := discovery.New(db, schema)
		if err != nil {
			t.Fatal(err)
		}
		public := &discovery.Server{Owner: owner}
		assertPublic := func(path string, want int) {
			t.Helper()
			request := httptest.NewRequest(http.MethodGet, path, nil).WithContext(ctx)
			response := httptest.NewRecorder()
			public.ServeHTTP(response, request)
			assertCartStatus(t, response.Code, want, response.Body.Bytes())
		}
		const path = "/v1/public/stores/store-a/offers/offer-a"
		assertPublic(path, http.StatusOK)
		increase := map[string]any{"operationId": "canonical-offer-test", "expectedVersion": 1,
			"lines": []map[string]any{{"offerId": "offer-a", "quantity": 3}}}
		for _, condition := range []struct {
			name, update, restore                string
			publicStatus, estimateQuantityStatus int
		}{
			{"stock below requested quantity", "offers SET stock_units=1 WHERE id='offer-a'", "offers SET stock_units=10 WHERE id='offer-a'", 200, 409},
			{"no stock", "offers SET stock_units=0 WHERE id='offer-a'", "offers SET stock_units=10 WHERE id='offer-a'", 404, 404},
			{"missing required attributes", "variants SET required_attributes_valid=false WHERE id='variant-a'", "variants SET required_attributes_valid=true WHERE id='variant-a'", 404, 404},
			{"inactive product", "products SET active=false WHERE id='product-a'", "products SET active=true WHERE id='product-a'", 404, 404},
			{"zero price", "offers SET price_yer=0 WHERE id='offer-a'", "offers SET price_yer=550 WHERE id='offer-a'", 404, 404},
		} {
			t.Run(condition.name, func(t *testing.T) {
				if _, err := db.ExecContext(ctx, "UPDATE "+schema+"."+condition.update); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					if _, err := db.ExecContext(ctx, "UPDATE "+schema+"."+condition.restore); err != nil {
						t.Error(err)
					}
				})
				assertPublic(path, condition.publicStatus)
				assertPublic(path+"/estimate?quantity=2", condition.estimateQuantityStatus)
				code, body := runCart(t, handler, "GET", "store-a", "customer-a", nil)
				assertCartStatus(t, code, http.StatusOK, body)
				var cart Snapshot
				if err := json.Unmarshal(body, &cart); err != nil || cart.Version != 1 || len(cart.Lines) != 1 || cart.Lines[0].PreviewAvailable {
					t.Fatalf("ineligible cart line must remain for recovery without offering purchase: %s", body)
				}
				code, body = runCart(t, handler, "PUT", "store-a", "customer-a", increase)
				assertCartStatus(t, code, http.StatusNotFound, body)
			})
		}
		assertPublic(path+"/estimate?quantity=2", http.StatusOK)
		var changes int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".customer_cart_commands WHERE operation_id='canonical-offer-test'").Scan(&changes); err != nil || changes != 0 {
			t.Fatalf("ineligible increases changed durable command history: %d %v", changes, err)
		}
		if _, err := db.ExecContext(ctx, "ALTER VIEW "+schema+".customer_offer_states RENAME TO unavailable_offer_states"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := db.ExecContext(ctx, "ALTER VIEW "+schema+".unavailable_offer_states RENAME TO customer_offer_states"); err != nil {
				t.Error(err)
			}
		})
		assertPublic(path, http.StatusServiceUnavailable)
		code, body := runCart(t, handler, "GET", "store-a", "customer-a", nil)
		assertCartStatus(t, code, http.StatusServiceUnavailable, body)
		code, body = runCart(t, handler, "PUT", "store-a", "customer-a", increase)
		assertCartStatus(t, code, http.StatusServiceUnavailable, body)
	})
	// Review the exact same owner cart, recipient purpose and owned address.
	t.Run("CartDirectoryOwnerReadback", func(t *testing.T) {
		verifyCartDirectoryOnPostgres(t, ctx, db, schema, handler)
	})
	t.Run("CheckoutIntentOwnerReadback", func(t *testing.T) {
		verifyCheckoutIntentOnPostgres(t, ctx, db, schema, handler)
	})
	t.Run("CheckoutCompositionOwnerReadback", func(t *testing.T) { verifyCheckoutComposition(t, ctx, db, schema) })
	t.Run("CheckoutReviewOwnerReadback", func(t *testing.T) {
		verifyCheckoutReviewOnPostgres(t, ctx, db, schema, handler)
	})
	t.Run("PrivateDecisionRequiresCurrentIdentity", func(t *testing.T) {
		verifyPrivateDecisions(t, ctx, db, schema)
	})
	// A new DSH read endpoint derives exact merchandise value from one real
	// PostgreSQL snapshot. It cannot claim delivery fees, a confirmed Order,
	// a WLT allocation or a checkout-ready state.
	status, amountBody := runEstimate(t, handler, "store-a", "customer-a", 1)
	assertCartStatus(t, status, 200, amountBody)
	var amount MerchandiseEstimate
	if err = json.Unmarshal(amountBody, &amount); err != nil ||
		amount.CartVersion != 1 || amount.MerchandiseSubtotalYER != "1100" ||
		len(amount.Lines) != 1 || amount.Lines[0].UnitYER != "550" ||
		amount.Lines[0].LineTotalYER != "1100" || amount.CheckoutReady {
		t.Fatalf("DSH owner merchandise estimate is not an exact read: %s %v", amountBody, err)
	}
	for _, denied := range []struct {
		token   string
		version int64
		status  int
	}{
		{"merchant-a", 1, 403}, {"customer-b", 1, 409}, {"customer-a", 0, 409},
		{"", 1, 401},
	} {
		got, response := runEstimate(t, handler, "store-a", denied.token, denied.version)
		assertCartStatus(t, got, denied.status, response)
	}
	status, body = runCart(t, handler, "PUT", "store-a", "customer-a", input)
	assertCartStatus(t, status, 200, body)
	var replay ChangeResult
	if err = json.Unmarshal(body, &replay); err != nil || !replay.Replay || replay.Cart.Version != 1 {
		t.Fatalf("Cart replay created another version: %s %v", body, err)
	}
	changed := map[string]any{"operationId": "cart-create-0001", "expectedVersion": 0,
		"lines": []map[string]any{{"offerId": "offer-a", "quantity": 3}}}
	status, body = runCart(t, handler, "PUT", "store-a", "customer-a", changed)
	assertCartStatus(t, status, 409, body)
	cross := map[string]any{"operationId": "cart-cross-store", "expectedVersion": 1,
		"lines": []map[string]any{{"offerId": "offer-b", "quantity": 1}}}
	status, body = runCart(t, handler, "PUT", "store-a", "customer-a", cross)
	assertCartStatus(t, status, 404, body)
	status, body = runCart(t, handler, "GET", "store-a", "customer-b", nil)
	assertCartStatus(t, status, 200, body)
	var empty Snapshot
	if err = json.Unmarshal(body, &empty); err != nil || empty.Version != 0 || len(empty.Lines) != 0 {
		t.Fatalf("cross actor leak: %s", body)
	}
	// Two distinct mutations at the same expectedVersion serialize on the
	// same DSH-owned Cart row. Exactly one may advance the durable version.
	contenders := []map[string]any{
		{"operationId": "cart-race-first", "expectedVersion": 1, "lines": []map[string]any{{"offerId": "offer-a", "quantity": 3}}},
		{"operationId": "cart-race-other", "expectedVersion": 1, "lines": []map[string]any{{"offerId": "offer-a", "quantity": 4}}},
	}
	var wg sync.WaitGroup
	results := make(chan int, 2)
	for _, change := range contenders {
		wg.Add(1)
		go func(c map[string]any) {
			defer wg.Done()
			code, _ := runCart(t, handler, "PUT", "store-a", "customer-a", c)
			results <- code
		}(change)
	}
	wg.Wait()
	close(results)
	nOk, nConflict := 0, 0
	for code := range results {
		if code == 200 {
			nOk++
		} else if code == 409 {
			nConflict++
		} else {
			t.Fatalf("unexpected raced Cart HTTP: %d", code)
		}
	}
	if nOk != 1 || nConflict != 1 {
		t.Fatalf("Cart optimistic race result %d successes, %d conflicts", nOk, nConflict)
	}
	var version, commands, lines int64
	if err = db.QueryRowContext(ctx, "SELECT version FROM "+schema+".customer_carts WHERE actor_id='customer-a' AND store_id='store-a'").Scan(&version); err != nil {
		t.Fatal(err)
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".customer_cart_commands WHERE actor_id='customer-a' AND store_id='store-a'").Scan(&commands); err != nil {
		t.Fatal(err)
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".customer_cart_lines WHERE actor_id='customer-a' AND store_id='store-a'").Scan(&lines); err != nil {
		t.Fatal(err)
	}
	if version != 2 || commands != 2 || lines != 1 {
		t.Fatalf("durable Cart readback version=%d commands=%d lines=%d", version, commands, lines)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".offers SET stock_units=0 WHERE id='offer-a'"); err != nil {
		t.Fatal(err)
	}
	status, body = runCart(t, handler, "GET", "store-a", "customer-a", nil)
	assertCartStatus(t, status, 200, body)
	var preview Snapshot
	if err = json.Unmarshal(body, &preview); err != nil || len(preview.Lines) != 1 || preview.Lines[0].PreviewAvailable {
		t.Fatalf("stale stock was displayed as available: %s", body)
	}
	status, amountBody = runEstimate(t, handler, "store-a", "customer-a", 2)
	assertCartStatus(t, status, 409, amountBody) // never quote unavailable stock
	noStock := map[string]any{"operationId": "cart-unavailable", "expectedVersion": 2,
		"lines": []map[string]any{{"offerId": "offer-a", "quantity": 5}}}
	status, body = runCart(t, handler, "PUT", "store-a", "customer-a", noStock)
	assertCartStatus(t, status, 404, body)
	if err = db.QueryRowContext(ctx, "SELECT version FROM "+schema+".customer_carts WHERE actor_id='customer-a' AND store_id='store-a'").Scan(&version); err != nil || version != 2 {
		t.Fatalf("stock denial still changed durable Cart version=%d err=%v", version, err)
	}
	// A recorded intent is historical evidence: a changed cart and depleted
	// stock must not erase its identity or allow a replacement stale intent.
	if rec := intentRequest(handler, "POST", "store-a", "checkout-intent-proof-01", "customer-a", intentSelection); rec.Code != 200 {
		t.Fatalf("intent recovery after cart/stock change: %d %s", rec.Code, rec.Body.String())
	}
	if rec := intentRequest(handler, "POST", "store-a", "checkout-intent-new-stock", "customer-a", strings.Replace(intentSelection, "Version\":1", "Version\":2", 1)); rec.Code != 409 {
		t.Fatalf("new intent admitted unavailable stock: %d %s", rec.Code, rec.Body.String())
	}
	// The owner may commit even when the network drops the acknowledgement.
	// Exactly the same operation must then replay, never post a second Cart change.
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".offers SET stock_units=10 WHERE id='offer-a'"); err != nil {
		t.Fatal(err)
	}
	lostChange := map[string]any{"operationId": "cart-lost-confirmation", "expectedVersion": 2,
		"lines": []map[string]any{{"offerId": "offer-a", "quantity": 3}}}
	lost := &closedAck{header: make(http.Header)}
	handler.ServeHTTP(lost, jsonCartRequest(t, "PUT", "store-a", "customer-a", lostChange))
	if lost.status != 200 {
		t.Fatalf("lost-ack mutation did not commit: %d", lost.status)
	}
	status, body = runCart(t, handler, "PUT", "store-a", "customer-a", lostChange)
	assertCartStatus(t, status, 200, body)
	if err = json.Unmarshal(body, &replay); err != nil || !replay.Replay || replay.Cart.Version != 3 {
		t.Fatalf("lost-ack retry created duplicate owner version: %s %v", body, err)
	}
	if err = db.QueryRowContext(ctx, "SELECT version FROM "+schema+".customer_carts WHERE actor_id='customer-a' AND store_id='store-a'").Scan(&version); err != nil || version != 3 {
		t.Fatalf("lost Cart confirmation was not durable or double-applied: %d %v", version, err)
	}
	// A Store can close between the commit and an acknowledgement retry.
	// The original operation remains readable; a fresh mutation must not
	// silently create a new draft for an unpublished Store.
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".stores SET published=false WHERE id='store-a'"); err != nil {
		t.Fatal(err)
	}
	status, body = runCart(t, handler, "PUT", "store-a", "customer-a", lostChange)
	assertCartStatus(t, status, 200, body)
	if err = json.Unmarshal(body, &replay); err != nil || !replay.Replay || replay.Cart.Version != 3 ||
		len(replay.Cart.Lines) != 1 || replay.Cart.Lines[0].PreviewAvailable {
		t.Fatalf("closed Store replay was not safely reconciled: %s %v", body, err)
	}
	newOperation := map[string]any{"operationId": "cart-after-closure", "expectedVersion": 3,
		"lines": []map[string]any{{"offerId": "offer-a", "quantity": 4}}}
	status, body = runCart(t, handler, "PUT", "store-a", "customer-a", newOperation)
	assertCartStatus(t, status, 404, body)
	t.Run("UnpublishedStoreCleanup", func(t *testing.T) {
		// A nonempty draft is rejected after unpublication, even if it
		// only reduces an existing quantity. The owner still permits clearing.
		reduction := map[string]any{"operationId": "cart-closed-reduce-01", "expectedVersion": 3,
			"lines": []map[string]any{{"offerId": "offer-a", "quantity": 2}}}
		status, body := runCart(t, handler, "PUT", "store-a", "customer-a", reduction)
		assertCartStatus(t, status, 404, body)
		status, body = runCart(t, handler, "GET", "store-a", "customer-a", nil)
		assertCartStatus(t, status, 200, body)
		var before Snapshot
		if err := json.Unmarshal(body, &before); err != nil || before.Version != 3 ||
			len(before.Lines) != 1 || before.Lines[0].Quantity != 3 || before.Lines[0].PreviewAvailable {
			t.Fatalf("closed Store rejection changed draft: %s %v", body, err)
		}
		clear := map[string]any{"operationId": "cart-closed-clear-01", "expectedVersion": 3, "lines": []map[string]any{}}
		for _, wantReplay := range []bool{false, true} {
			status, body = runCart(t, handler, "PUT", "store-a", "customer-a", clear)
			assertCartStatus(t, status, 200, body)
			var result ChangeResult
			if err := json.Unmarshal(body, &result); err != nil || result.Replay != wantReplay ||
				result.Cart.Version != 4 || len(result.Cart.Lines) != 0 {
				t.Fatalf("closed Store clear failed: %s %v", body, err)
			}
		}
		var version, commands, lines int
		if err := db.QueryRowContext(ctx, "SELECT version,(SELECT count(*) FROM "+schema+".customer_cart_commands WHERE actor_id='customer-a' AND store_id='store-a'),(SELECT count(*) FROM "+schema+".customer_cart_lines WHERE actor_id='customer-a' AND store_id='store-a') FROM "+schema+".customer_carts WHERE actor_id='customer-a' AND store_id='store-a'").Scan(&version, &commands, &lines); err != nil || version != 4 || commands != 4 || lines != 0 {
			t.Fatalf("closed Store cleanup durable state mismatch: %d/%d/%d %v", version, commands, lines, err)
		}
	})
	t.Run("BulkUnavailableCleanup", func(t *testing.T) {
		for _, q := range []string{
			"INSERT INTO " + schema + ".products(id,store_id,name,active) VALUES ('cleanup-p1','store-b','Unavailable one',true),('cleanup-p2','store-b','Unavailable two',true)",
			"INSERT INTO " + schema + ".variants(id,product_id,sellable,required_attributes_valid) VALUES ('cleanup-v1','cleanup-p1',true,true),('cleanup-v2','cleanup-p2',true,true)",
			"INSERT INTO " + schema + ".offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units) VALUES ('cleanup-o1','store-b','cleanup-p1','cleanup-v1',true,true,100,10),('cleanup-o2','store-b','cleanup-p2','cleanup-v2',true,true,200,10)",
		} {
			if _, e := db.ExecContext(ctx, q); e != nil {
				t.Fatal(e)
			}
		}
		change := func(id string, version int, offers ...string) map[string]any {
			items := make([]map[string]any, 0, len(offers))
			for _, offer := range offers {
				items = append(items, map[string]any{"offerId": offer, "quantity": 3})
			}
			return map[string]any{"operationId": id, "expectedVersion": version, "lines": items}
		}
		status, b := runCart(t, handler, "PUT", "store-b", "customer-a", change("cleanup-create-01", 0, "offer-b", "cleanup-o1", "cleanup-o2"))
		assertCartStatus(t, status, 200, b)
		if _, e := db.ExecContext(ctx, "UPDATE "+schema+".offers SET stock_units=0 WHERE id IN ('cleanup-o1','cleanup-o2')"); e != nil {
			t.Fatal(e)
		}
		status, b = runCart(t, handler, "GET", "store-b", "customer-a", nil)
		assertCartStatus(t, status, 200, b)
		var snapshot Snapshot
		if e := json.Unmarshal(b, &snapshot); e != nil || snapshot.Version != 1 || len(snapshot.Lines) != 3 {
			t.Fatalf("cleanup source invalid %s %v", b, e)
		}
		invalid := 0
		for _, l := range snapshot.Lines {
			if !l.PreviewAvailable {
				invalid++
			}
		}
		if invalid != 2 {
			t.Fatalf("expected two unavailable lines: %+v", snapshot)
		}
		status, b = runCart(t, handler, "PUT", "store-b", "customer-a", change("cleanup-single-01", 1, "offer-b", "cleanup-o2"))
		assertCartStatus(t, status, 200, b)
		var single ChangeResult
		if e := json.Unmarshal(b, &single); e != nil || single.Cart.Version != 2 || len(single.Cart.Lines) != 2 ||
			single.Cart.Lines[0].OfferID != "cleanup-o2" || single.Cart.Lines[0].PreviewAvailable {
			t.Fatalf("single removal did not retain the other unavailable line: %s %v", b, e)
		}
		reduce := map[string]any{"operationId": "cleanup-reduce-01", "expectedVersion": 2, "lines": []map[string]any{
			{"offerId": "offer-b", "quantity": 3},
			{"offerId": "cleanup-o2", "quantity": 2},
		}}
		status, b = runCart(t, handler, "PUT", "store-b", "customer-a", reduce)
		assertCartStatus(t, status, 200, b)
		var reduced ChangeResult
		if e := json.Unmarshal(b, &reduced); e != nil || reduced.Cart.Version != 3 ||
			len(reduced.Cart.Lines) != 2 || reduced.Cart.Lines[0].Quantity != 2 || reduced.Cart.Lines[0].PreviewAvailable {
			t.Fatalf("reduction did not preserve unavailable state: %s %v", b, e)
		}
		status, b = runEstimate(t, handler, "store-b", "customer-a", 3)
		assertCartStatus(t, status, 409, b)
		if _, e := db.ExecContext(ctx, "UPDATE "+schema+".offers SET stock_units=2 WHERE id='cleanup-o2'"); e != nil {
			t.Fatal(e)
		}
		status, b = runEstimate(t, handler, "store-b", "customer-a", 3)
		assertCartStatus(t, status, 200, b)
		if _, e := db.ExecContext(ctx, "UPDATE "+schema+".offers SET stock_units=0 WHERE id='cleanup-o2'"); e != nil {
			t.Fatal(e)
		}
		status, b = runCart(t, handler, "PUT", "store-b", "customer-a", change("cleanup-increase-01", 3, "offer-b", "cleanup-o2"))
		assertCartStatus(t, status, 404, b)
		status, b = runCart(t, handler, "PUT", "store-b", "customer-a", change("cleanup-readd-01", 3, "offer-b", "cleanup-o1"))
		assertCartStatus(t, status, 404, b)
		status, b = runCart(t, handler, "PUT", "store-b", "customer-a", change("cleanup-foreign-01", 3, "offer-a"))
		assertCartStatus(t, status, 404, b)
		status, b = runCart(t, handler, "PUT", "store-b", "customer-b", change("cleanup-other-actor-01", 0, "cleanup-o2"))
		assertCartStatus(t, status, 404, b)
		operation := change("cleanup-bulk-01", 3, "offer-b")
		status, b = runCart(t, handler, "PUT", "store-b", "customer-a", operation)
		assertCartStatus(t, status, 200, b)
		var applied ChangeResult
		if e := json.Unmarshal(b, &applied); e != nil || applied.Replay || applied.Cart.Version != 4 || len(applied.Cart.Lines) != 1 || applied.Cart.Lines[0].OfferID != "offer-b" || applied.Cart.Lines[0].Quantity != 3 {
			t.Fatalf("cleanup failed %s %v", b, e)
		}
		status, b = runCart(t, handler, "PUT", "store-b", "customer-a", operation)
		assertCartStatus(t, status, 200, b)
		if e := json.Unmarshal(b, &applied); e != nil || !applied.Replay || applied.Cart.Version != 4 {
			t.Fatalf("cleanup replay failed %s %v", b, e)
		}
		status, b = runCart(t, handler, "PUT", "store-b", "customer-a", change("cleanup-stale-01", 1))
		assertCartStatus(t, status, 409, b)
		var v, c, n int
		var offer string
		var qty int
		if e := db.QueryRowContext(ctx, "SELECT version,(SELECT count(*) FROM "+schema+".customer_cart_commands WHERE actor_id='customer-a' AND store_id='store-b'),(SELECT count(*) FROM "+schema+".customer_cart_lines WHERE actor_id='customer-a' AND store_id='store-b') FROM "+schema+".customer_carts WHERE actor_id='customer-a' AND store_id='store-b'").Scan(&v, &c, &n); e != nil || v != 4 || c != 4 || n != 1 {
			t.Fatalf("durable cleanup mismatch %d/%d/%d %v", v, c, n, e)
		}
		if e := db.QueryRowContext(ctx, "SELECT offer_id,quantity FROM "+schema+".customer_cart_lines WHERE actor_id='customer-a' AND store_id='store-b'").Scan(&offer, &qty); e != nil || offer != "offer-b" || qty != 3 {
			t.Fatalf("eligible line changed %s/%d %v", offer, qty, e)
		}
		t.Log("BULK_CLEANUP_OWNER_PASS retained=offer-b quantity=3 version=4 commands=4 removed_one=true decreased=true increase_rejected=true stale_rejected=true replay=true")
	})
	t.Run("ExactRevisionDomain", func(t *testing.T) {
		const maximum int64 = 9007199254740991
		const key = " WHERE actor_id='customer-a' AND store_id='store-b'"
		carts := schema + ".customer_carts"
		commands := schema + ".customer_cart_commands"
		if _, err := db.ExecContext(ctx, "UPDATE "+carts+" SET version=$1"+key, maximum-1); err != nil {
			t.Fatal(err)
		}
		input := map[string]any{"operationId": "cart-terminal-01", "expectedVersion": maximum - 1,
			"lines": []map[string]any{{"offerId": "offer-b", "quantity": 3}}}
		for _, wantReplay := range []bool{false, true} {
			status, body := runCart(t, handler, "PUT", "store-b", "customer-a", input)
			assertCartStatus(t, status, 200, body)
			var result ChangeResult
			if err := json.Unmarshal(body, &result); err != nil || result.Cart.Version != maximum || result.Replay != wantReplay {
				t.Fatalf("terminal receipt mismatch: %s %v", body, err)
			}
		}
		status, body := runCart(t, handler, "GET", "store-b", "customer-a", nil)
		assertCartStatus(t, status, 200, body)
		var snapshot Snapshot
		if err := json.Unmarshal(body, &snapshot); err != nil || snapshot.Version != maximum {
			t.Fatalf("terminal read mismatch: %s %v", body, err)
		}
		status, body = runCart(t, handler, "PUT", "store-b", "customer-a", map[string]any{
			"operationId": "cart-terminal-02", "expectedVersion": maximum, "lines": []any{},
		})
		assertCartStatus(t, status, 400, body)
		for _, table := range []string{carts, commands} {
			where := key
			if table == commands {
				where += " AND operation_id='cart-terminal-01'"
			}
			for _, invalid := range []int64{-1, maximum + 1} {
				_, err := db.ExecContext(ctx, "UPDATE "+table+" SET version=$1"+where, invalid)
				var rejected *pq.Error
				if !errors.As(err, &rejected) || rejected.Code != "23514" {
					t.Errorf("revision %d in %s not rejected by CHECK: %v", invalid, table, err)
					if err == nil {
						if _, resetErr := db.ExecContext(ctx, "UPDATE "+table+" SET version=$1"+where, maximum); resetErr != nil {
							t.Fatal(resetErr)
						}
					}
				}
			}
		}
		var current, receipts int64
		if err := db.QueryRowContext(ctx, "SELECT version,(SELECT count(*) FROM "+commands+key+" AND operation_id IN ('cart-terminal-01','cart-terminal-02')) FROM "+carts+key).Scan(&current, &receipts); err != nil || current != maximum || receipts != 1 {
			t.Fatalf("terminal durable state mismatch: %d/%d %v", current, receipts, err)
		}
		// Deliberately recreate only the historical permissive checks in this
		// disposable fixture. Test legacy invalid data without changing retained
		// databases or the source baseline; restore the admitted state afterward.
		for _, table := range []string{carts, commands} {
			name := strings.Split(table, ".")[1] + "_version_check"
			minimum := 0
			if table == commands {
				minimum = 1
			}
			if _, err := db.ExecContext(ctx, "ALTER TABLE "+table+" DROP CONSTRAINT "+name+
				", ADD CONSTRAINT "+name+" CHECK (version >= "+strconv.Itoa(minimum)+")"); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := db.ExecContext(ctx, "UPDATE "+carts+" SET version=$1"+key, maximum+1); err != nil {
			t.Fatal(err)
		}
		status, body = runCart(t, handler, "GET", "store-b", "customer-a", nil)
		if status != 503 {
			t.Errorf("invalid stored revision escaped owner read: %d %s", status, body)
		}
		status, body = runCart(t, handler, "PUT", "store-b", "customer-a", input)
		if status != 503 {
			t.Errorf("invalid stored revision escaped command admission: %d %s", status, body)
		}
		if _, err := db.ExecContext(ctx, "UPDATE "+carts+" SET version=$1"+key, maximum); err != nil {
			t.Fatal(err)
		}
		if _, err := db.ExecContext(ctx, "UPDATE "+commands+" SET version=$1"+key+" AND operation_id='cart-terminal-01'", maximum+1); err != nil {
			t.Fatal(err)
		}
		status, body = runCart(t, handler, "PUT", "store-b", "customer-a", input)
		if status != 503 {
			t.Errorf("invalid stored receipt escaped command admission: %d %s", status, body)
		}
		if _, err := db.ExecContext(ctx, "UPDATE "+commands+" SET version=$1"+key+" AND operation_id='cart-terminal-01'", maximum); err != nil {
			t.Fatal(err)
		}
		for _, table := range []string{carts, commands} {
			name := strings.Split(table, ".")[1] + "_version_check"
			minimum := 0
			if table == commands {
				minimum = 1
			}
			if _, err := db.ExecContext(ctx, "ALTER TABLE "+table+" DROP CONSTRAINT "+name+
				", ADD CONSTRAINT "+name+" CHECK (version BETWEEN "+strconv.Itoa(minimum)+" AND 9007199254740991)"); err != nil {
				t.Fatal(err)
			}
		}
		status, body = runCart(t, handler, "PUT", "store-b", "customer-a", input)
		assertCartStatus(t, status, 200, body)
	})
	t.Run("SessionWithdrawnAfterCommit", func(t *testing.T) {
		// The other synthetic customer can clear its own draft even when the
		// Store is closed. Keep this separate from the main cart fixture.
		var before int64
		err := db.QueryRowContext(ctx, "SELECT version FROM "+schema+".customer_carts WHERE actor_id='customer-b' AND store_id='store-a'").Scan(&before)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			t.Fatal(err)
		}
		input := map[string]any{"operationId": "cart-session-withdrawn-01", "expectedVersion": before, "lines": []map[string]any{}}
		for _, operation := range []string{"new", "replay"} {
			t.Run(operation, func(t *testing.T) {
				// First admission and precommit admission succeed. The
				// next admission, after the native commit, is withdrawn.
				identity := &cartReceiptTestIdentity{remaining: 2}
				withdrawn, err := mountCustomerRoutes(http.NewServeMux(), db, schema, identity)
				if err != nil {
					t.Fatal(err)
				}
				status, body := runCart(t, withdrawn, "PUT", "store-a", "customer-b", input)
				assertCartStatus(t, status, 503, body)
				if string(body) != "{\"error\":\"OPERATION_RESULT_UNKNOWN\"}\n" {
					t.Fatalf("withdrawn session exposed a private receipt: %s", body)
				}
				var version int64
				var count int
				if err := db.QueryRowContext(ctx, "SELECT version FROM "+schema+".customer_carts WHERE actor_id='customer-b' AND store_id='store-a'").Scan(&version); err != nil {
					t.Fatal(err)
				}
				if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".customer_cart_commands WHERE actor_id='customer-b' AND store_id='store-a' AND operation_id='cart-session-withdrawn-01'").Scan(&count); err != nil {
					t.Fatal(err)
				}
				if version != before+1 || count != 1 {
					t.Fatalf("operation not conserved: version=%d commands=%d", version, count)
				}
				status, body = runCart(t, handler, "PUT", "store-a", "customer-b", input)
				assertCartStatus(t, status, 200, body)
				var recovered ChangeResult
				if err := json.Unmarshal(body, &recovered); err != nil || !recovered.Replay || recovered.Cart.ActorID != "customer-b" || recovered.Cart.Version != before+1 {
					t.Fatalf("same identity did not recover its exact operation: %s (%v)", body, err)
				}
			})
		}
	})
	sessions.mu.Lock()
	sessions.revoked = true
	sessions.mu.Unlock()
	status, body = runCart(t, handler, "GET", "store-a", "customer-a", nil)
	assertCartStatus(t, status, 401, body)
	t.Logf("DSH_CART_OWNER_POSTGRES_PASS version=%d commands=%d lines=%d replay_and_actor_isolation=true", version, commands, lines)
	t.Run("RejectTemporaryOwnerRelations", func(t *testing.T) {
		verifyMissingOwnerRelations(t, dsn, schema)
	})
}

// The public contract requires an explicit optimistic version. Without it,
// Go's zero value would silently turn a malformed first write into version 0.
func TestCustomerCartRequiresExplicitExpectedVersion(t *testing.T) {
	scope, err := customeraccess.New(&sql.DB{}, "dsh_test_commands", &testSession{})
	if err != nil {
		t.Fatal(err)
	}
	handler := &Handler{Scope: scope}
	router := http.NewServeMux()
	router.HandleFunc("PUT /v1/carts/{storeID}", handler.put)
	cases := []struct {
		name    string
		version any
		omit    bool
		want    int
	}{
		{name: "missing", omit: true, want: http.StatusBadRequest},
		{name: "null", version: nil, want: http.StatusBadRequest},
		{name: "fractional", version: 0.5, want: http.StatusBadRequest},
		{name: "negative", version: -1, want: http.StatusBadRequest},
		{name: "explicit zero", version: 0, want: http.StatusUnauthorized},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			payload := map[string]any{
				"operationId": "cart-explicit-version-001",
				"lines":       []any{},
			}
			if !tc.omit {
				payload["expectedVersion"] = tc.version
			}
			response := httptest.NewRecorder()
			router.ServeHTTP(response, jsonCartRequest(t, http.MethodPut, "store-a", "", payload))
			assertCartStatus(t, response.Code, tc.want, response.Body.Bytes())
		})
	}
}

func TestCustomerCartRequiresCurrentVerifiedCustomer(t *testing.T) {
	if _, err := mountCustomerRoutes(http.NewServeMux(), nil, "dsh_test_cart_ci", &testSession{}); err == nil {
		t.Fatal("nil Cart owner database accepted")
	}
	if _, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, "dsh_test_cart_ci", nil); err == nil {
		t.Fatal("nil Identity verifier accepted")
	}
	negativeVersion := int64(-1)
	changes := []Change{
		{},
		{OperationID: "cart-12345", ExpectedVersion: &negativeVersion, Lines: []struct {
			OfferID  string `json:"offerId"`
			Quantity int64  `json:"quantity"`
		}{}},
	}
	for _, c := range changes {
		if validChange(c) {
			t.Fatal("invalid Cart payload passed")
		}
	}
}

// A synthetic namespace without its real tables must not silently resolve a
// relation to a temporary table on the pooled connection, even for empty reads.
// The fixture role may create temporary tables; the dedicated runtime role cannot.
func verifyMissingOwnerRelations(t *testing.T, dsn, sourceSchema string) {
	t.Helper()
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	var database, role string
	if err = db.QueryRow("SELECT current_database(),current_user").Scan(&database, &role); err != nil || database != "bthwani_dsh_regression_test" || role != "bthwani_dsh_regression_owner" {
		t.Fatalf("wrong disposable owner: %v", err)
	}
	const schema = "dsh_test_cart_scope_fixture"
	if _, err = db.Exec("CREATE SCHEMA " + schema); err != nil {
		t.Fatal(err)
	}
	for _, relation := range []string{"customer_carts", "customer_cart_lines", "customer_cart_commands", "customer_addresses", "customer_favorite_stores", "stores", "service_cities", "verticals", "products", "variants", "offers", "service_city_delivery_policies", "store_operational_availability", "store_operational_weekly_hours"} {
		if _, err = db.Exec("CREATE TEMP TABLE " + relation + " (LIKE " + sourceSchema + "." + relation + " INCLUDING ALL)"); err != nil {
			t.Fatalf("temporary fixture %s: %v", relation, err)
		}
	}
	if _, err = db.Exec("INSERT INTO pg_temp.service_cities(id,active) VALUES ('sanaa',true)"); err != nil {
		t.Fatal(err)
	}
	h, err := mountCustomerRoutes(http.NewServeMux(), db, schema, &testSession{})
	if err != nil {
		t.Fatal(err)
	}
	const cart = "/v1/carts/store-a"
	const address = "/v1/addresses/" + addressID
	const favorites = "/v1/customers/me/favorite-stores"
	addr, err := json.Marshal(addressInput())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ method, path, body string }{
		{"GET", "/v1/carts", ""},
		{"GET", cart, ""},
		{"GET", cart + "/merchandise-estimate?expectedVersion=0", ""},
		{"GET", cart + "/serviceability?addressId=" + addressID, ""},
		{"POST", cart + "/checkout-review", "{\"expectedCartVersion\":1,\"salesChannel\":\"DIRECT\",\"recipientPurpose\":\"SELF\",\"fulfillmentMode\":\"CUSTOMER_PICKUP\"}"},
		{"PUT", cart, "{\"operationId\":\"scope-fixture-cart-01\",\"expectedVersion\":0,\"lines\":[]}"},
		{"GET", "/v1/addresses", ""},
		{"GET", address, ""},
		{"PUT", address, string(addr)},
		{"GET", favorites, ""},
		{"GET", favorites + "/store-a", ""},
		{"PUT", favorites + "/store-a", "{\"favorite\":true}"},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			var body []byte
			if tc.body != "" {
				body = []byte(tc.body)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, addressRequest(tc.method, tc.path, "customer-a", body))
			if w.Code != 503 || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("absent owner relation must return unavailable, not temporary data: status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
	for _, relation := range []string{"customer_carts", "customer_cart_lines", "customer_cart_commands", "customer_addresses", "customer_favorite_stores"} {
		var count int
		if err = db.QueryRow("SELECT count(*) FROM pg_temp." + relation).Scan(&count); err != nil || count != 0 {
			t.Errorf("unexpected temporary %s write: rows=%d error=%v", relation, count, err)
		}
	}
}

// Synthetic Identity only: the integration above still uses real PostgreSQL.
type cartReceiptTestIdentity struct {
	remaining int
}

func (i *cartReceiptTestIdentity) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	if i.remaining == 0 {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	i.remaining--
	return (&testSession{}).ResolveCurrentSession(ctx, token)
}

func TestCartCompletionRevalidatesReceipt(t *testing.T) {
	for _, replay := range []bool{false, true} {
		for _, tc := range []struct {
			name       string
			before     bool
			after      bool
			failCommit bool
			status     int
			commits    int
		}{
			{"current", true, true, false, 200, 1},
			{"withdrawn before commit", false, false, false, 401, 0},
			{"withdrawn after commit", true, false, false, 503, 1},
			{"commit result unknown", true, true, true, 503, 1},
		} {
			t.Run(tc.name+"/replay="+strconv.FormatBool(replay), func(t *testing.T) {
				identity := &testSession{revoked: !tc.before}
				scope, err := customeraccess.New(&sql.DB{}, "dsh_test_commands", identity)
				if err != nil {
					t.Fatal(err)
				}
				h := &Handler{Scope: scope}
				receipt := ChangeResult{Cart: testEstimateCart("100", 1, true), Replay: replay}
				commits := 0
				got, status := h.completeChange(t.Context(), "customer-a", cartTestBearer("customer-a"), receipt, func() error {
					commits++
					identity.revoked = !tc.after
					if tc.failCommit {
						return errors.New("synthetic lost commit acknowledgement")
					}
					return nil
				})
				if status != tc.status || commits != tc.commits {
					t.Fatalf("status=%d commits=%d want %d/%d", status, commits, tc.status, tc.commits)
				}
				if status == 200 {
					if got.Cart.ActorID != receipt.Cart.ActorID || got.Cart.Version != receipt.Cart.Version || got.Replay != replay {
						t.Fatalf("admitted receipt changed: %#v", got)
					}
				} else if got.Cart.ActorID != "" || got.Cart.Version != 0 || got.Cart.Lines != nil || got.Replay {
					t.Fatalf("unverified receipt escaped: %#v", got)
				}
			})
		}
	}
}
