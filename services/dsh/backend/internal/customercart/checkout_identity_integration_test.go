package customercart

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

// The joined orderability stage already provisions separately owned databases
// and denies cross-owner connections. Exercise the actual Identity executable
// and DSH HTTP handler, not a substituted Identity implementation.
func TestIsolatedRealIdentityAndCheckoutIntent(t *testing.T) {
	dsn := os.Getenv("BTHWANI_DSH_TEST_DATABASE_URL")
	binary := os.Getenv("BTHWANI_IDENTITY_TEST_BINARY")
	identitySQL := os.Getenv("BTHWANI_IDENTITY_TEST_SQL_DIR")
	identityURL := os.Getenv("BTHWANI_JOINED_IDENTITY_DATABASE_URL")
	if dsn == "" && binary == "" && identitySQL == "" && identityURL == "" {
		t.Skip("NOT_RUN: joined Identity/DSH fixture not configured")
	}
	if os.Getenv("BTHWANI_DSH_TEST_CONTAINER") != "bthwani-ci-dsh-orderability-pg" ||
		os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		binary != "/agent02/bin/identity" || identitySQL != "/agent02/services/identity/database/schema" ||
		!testfixture.AdmitOwnerDSN("dsh", testfixture.OrderabilityDatabase, testfixture.OrderabilityRole, dsn, os.Getenv("PGHOSTADDR"), os.Getenv("PGSERVICE")) {
		t.Fatal("refusing incomplete or noncanonical joined fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("DSH fixture connection unavailable")
	}
	defer db.Close()
	identityDB, identityDSN := testfixture.OpenJoinedIdentity(t)
	var entropy [8]byte
	if _, err := rand.Read(entropy[:]); err != nil {
		t.Fatal("fixture entropy unavailable")
	}
	dshSchema, identitySchema := fmt.Sprintf("dsh_test_intent_%x", entropy), fmt.Sprintf("identity_test_intent_%x", entropy)
	fresh := func(db *sql.DB, owner, schema, dir string) {
		t.Helper()
		testfixture.Fresh(t, ctx, db, owner, schema, dir)
		t.Cleanup(func() {
			cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
			defer stop()
			// Open a new connection because the local DSH connection may have
			// been closed at the end of the test body.
			raw := dsn
			if owner == "identity" {
				raw = identityDSN
			}
			conn, e := sql.Open("postgres", raw)
			if e != nil {
				t.Error("fixture cleanup connection failed")
				return
			}
			defer conn.Close()
			if _, e := conn.ExecContext(cleanup, "DROP SCHEMA "+schema+" CASCADE"); e != nil {
				t.Error("fixture schema cleanup failed")
			}
		})
	}
	fresh(db, "dsh", dshSchema, "/agent02/services/dsh/database/schema")
	fresh(identityDB, "identity", identitySchema, identitySQL)
	seed := func(db *sql.DB, query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal("synthetic fixture seed failed")
		}
	}
	const a, b, merchant = "checkout-customer-a", "checkout-customer-b", "checkout-merchant"
	for _, actor := range []struct{ id, role string }{{a, "customer"}, {b, "customer"}, {merchant, "merchant"}} {
		seed(identityDB, "INSERT INTO "+identitySchema+".actors(id,status,verified_at) VALUES($1,'ACTIVE',now())", actor.id)
		seed(identityDB, "INSERT INTO "+identitySchema+".actor_roles(actor_id,role,status) VALUES($1,$2,'ACTIVE')", actor.id, actor.role)
	}
	issue := func(actor, role string) (string, [32]byte) {
		t.Helper()
		var secret [32]byte
		if _, e := rand.Read(secret[:]); e != nil {
			t.Fatal("session fixture entropy unavailable")
		}
		digest := sha256.Sum256(secret[:])
		seed(identityDB, "INSERT INTO "+identitySchema+".auth_sessions(token_digest,actor_id,role,actor_version,role_version,expires_at) VALUES($1,$2,$3,1,1,$4)", digest[:], actor, role, time.Now().UTC().Add(time.Hour))
		return base64.RawURLEncoding.EncodeToString(secret[:]), digest
	}
	tokenA, digestA := issue(a, "customer")
	tokenB, _ := issue(b, "customer")
	tokenMerchant, _ := issue(merchant, "merchant")
	successor, _ := issue(a, "customer")
	for _, statement := range []string{
		"INSERT INTO " + dshSchema + ".service_cities(id,active,timezone_name) VALUES('sanaa',true,'Asia/Aden')",
		"INSERT INTO " + dshSchema + ".verticals(id,active) VALUES('grocery',true)",
		"INSERT INTO " + dshSchema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES('store-a','checkout-merchant','sanaa','grocery','MARKETPLACE','Synthetic Store A',true),('store-b','checkout-merchant','sanaa','grocery','MARKETPLACE','Synthetic Store B',true)",
		"INSERT INTO " + dshSchema + ".products(id,store_id,name,active) VALUES('product-a','store-a','Synthetic product A',true),('product-b','store-b','Synthetic product B',true)",
		"INSERT INTO " + dshSchema + ".variants(id,product_id,sellable,required_attributes_valid) VALUES('variant-a','product-a',true,true),('variant-b','product-b',true,true)",
		"INSERT INTO " + dshSchema + ".offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units) VALUES('offer-a','store-a','product-a','variant-a',true,true,550,10),('offer-b','store-b','product-b','variant-b',true,true,225,8)",
	} {
		seed(db, statement)
	}

	const identityOrigin = "http://127.0.0.1:13302"
	identity, err := identityaccess.NewIdentitySessionHTTP(identityOrigin)
	if err != nil {
		t.Fatal(err)
	}
	// Own each process explicitly: wait for termination before restarting
	// on the same isolated endpoint, and register cleanup for failures.
	startIdentity := func(token string) func() {
		t.Helper()
		proc := exec.CommandContext(ctx, binary)
		proc.Env = append(os.Environ(), "BTHWANI_ISOLATED_TEST_MODE=true", "BTHWANI_ISOLATED_CONTAINER_MODE=false", "IDENTITY_DB_SCHEMA="+identitySchema,
			"IDENTITY_TEST_DATABASE_URL="+identityDSN, "IDENTITY_DEV_LISTEN_ADDR=127.0.0.1:13302")
		proc.Stdout, proc.Stderr = io.Discard, io.Discard
		if err := proc.Start(); err != nil {
			t.Fatal("real Identity fixture could not start")
		}
		stopped := false
		stop := func() {
			if stopped {
				return
			}
			stopped = true
			if err := proc.Process.Kill(); err != nil {
				t.Errorf("Identity process termination failed: %v", err)
			}
			_ = proc.Wait()
		}
		t.Cleanup(stop)
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
			actor, e := identity.ResolveCurrentSession(ctx, token)
			if e == nil && actor.Subject == a && actor.Role == identityaccess.CustomerRole {
				return stop
			}
			time.Sleep(60 * time.Millisecond)
		}
		t.Fatal("real Identity did not verify synthetic Customer")
		return stop
	}
	stopIdentity := startIdentity(tokenA)

	openDSH := func() *httptest.Server {
		t.Helper()
		h, e := mountCustomerRoutes(http.NewServeMux(), db, dshSchema, identity)
		if e != nil {
			t.Fatal(e)
		}
		return httptest.NewServer(h)
	}
	server := openDSH()
	defer server.Close()
	client := &http.Client{Timeout: 8 * time.Second}
	request := func(origin, method, path, token, body string, status int) []byte {
		t.Helper()
		req, e := http.NewRequestWithContext(ctx, method, origin+path, strings.NewReader(body))
		if e != nil {
			t.Fatal("request construction failed")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		res, e := client.Do(req)
		if e != nil {
			t.Fatal("owner HTTP request failed")
		}
		defer res.Body.Close()
		raw, e := io.ReadAll(io.LimitReader(res.Body, 32769))
		if e != nil || len(raw) > 32768 || res.StatusCode != status || res.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s status=%d want=%d", method, path, res.StatusCode, status)
		}
		return raw
	}
	const cart = `{"operationId":"joined-cart-create","expectedVersion":0,"lines":[{"offerId":"offer-a","quantity":2}]}`
	for _, token := range []string{tokenA, tokenB} {
		request(server.URL, "PUT", "/v1/carts/store-a", token, cart, 200)
	}
	const path = "/v1/carts/store-a/checkout-intents/joined-checkout"
	request(server.URL, "GET", path, tokenA, "", 404)
	request(server.URL, "POST", path, tokenMerchant, intentSelection, 403)
	first := request(server.URL, "POST", path, tokenA, intentSelection, 200)
	var receipt checkoutIntentReceipt
	if json.Unmarshal(first, &receipt) != nil || receipt.ActorID != a || receipt.StoreID != "store-a" || receipt.OperationID != "joined-checkout" ||
		receipt.Status != intentRecorded || !checkoutIDRule.MatchString(receipt.CheckoutID) {
		t.Fatal("incorrect owner receipt")
	}
	request(server.URL, "GET", path, tokenB, "", 404)
	request(server.URL, "POST", path, tokenA, strings.Replace(intentSelection, "DIRECT", "MARKETPLACE", 1), 409)
	second := request(server.URL, "POST", path, tokenB, intentSelection, 200)
	var foreign checkoutIntentReceipt
	if json.Unmarshal(second, &foreign) != nil || foreign.ActorID != b || foreign.CheckoutID == receipt.CheckoutID {
		t.Fatal("actor-scoped operation or global Checkout identity failed")
	}

	const directory = "/v1/carts/store-a/checkout-intents"
	for _, pair := range []struct {
		token    string
		expected checkoutIntentReceipt
	}{{tokenA, receipt}, {tokenB, foreign}} {
		raw := request(server.URL, "GET", directory, pair.token, "", 200)
		var page checkoutIntentPage
		if json.Unmarshal(raw, &page) != nil || page.ActorID != pair.expected.ActorID || page.StoreID != "store-a" ||
			len(page.Intents) != 1 || page.Intents[0] != pair.expected || page.NextCursor != "" {
			t.Fatal("directory leaked or omitted scope")
		}
	}
	request(server.URL, "GET", directory, tokenMerchant, "", 403)

	const parentPath = compositionPath + "joined-composition"
	const children = `{"children":[{"storeId":"store-b","operationId":"joined-checkout-b"},{"storeId":"store-a","operationId":"joined-checkout"}]}`
	const secondStorePath = "/v1/carts/store-b/checkout-intents/joined-checkout-b"
	request(server.URL, "PUT", "/v1/carts/store-b", tokenA, strings.Replace(cart, "offer-a", "offer-b", 1), 200)
	var otherStore checkoutIntentReceipt
	if json.Unmarshal(request(server.URL, "POST", secondStorePath, tokenA, intentSelection, 200), &otherStore) != nil ||
		otherStore.ActorID != a || otherStore.StoreID != "store-b" || otherStore.OperationID != "joined-checkout-b" ||
		!checkoutIDRule.MatchString(otherStore.CheckoutID) || receipt.CheckoutID == otherStore.CheckoutID {
		t.Fatal("incorrect second Store owner receipt")
	}
	parentBody := request(server.URL, "POST", parentPath, tokenA, children, 200)
	var parent checkoutComposition
	if json.Unmarshal(parentBody, &parent) != nil || !parentCheckoutIDRule.MatchString(parent.ParentCheckoutID) ||
		parent.ActorID != a || parent.OperationID != "joined-composition" || parent.Status != "COMPOSITION_RECORDED" ||
		len(parent.Children) != 2 || parent.Children[0] != receipt || parent.Children[1] != otherStore {
		t.Fatal("joined parent did not record both scoped child receipts")
	}
	if !bytes.Equal(parentBody, request(server.URL, "GET", parentPath, tokenA, "", 200)) {
		t.Fatal("joined parent readback did not match its receipt")
	}
	request(server.URL, "GET", parentPath, tokenB, "", 404)

	// Real Identity logout, not a fake verifier or manual mutation. Durable
	// DSH state is preserved, but the old bearer can no longer read or write.
	request(identityOrigin, "DELETE", "/v1/sessions/current", tokenA, "", 204)
	request(server.URL, "GET", path, tokenA, "", 401)
	request(server.URL, "GET", directory, tokenA, "", 401)
	request(server.URL, "POST", path, tokenA, intentSelection, 401)
	for _, attempt := range []struct{ method, body string }{{"GET", ""}, {"POST", children}} {
		got := request(server.URL, attempt.method, parentPath, tokenA, attempt.body, 401)
		if string(got) != "{\"error\":\"UNAUTHORIZED_OR_OWNER_UNAVAILABLE\"}\n" {
			t.Fatal("revoked bearer received composition data")
		}
	}
	var revoked bool
	if err := identityDB.QueryRowContext(ctx, "SELECT revoked_at IS NOT NULL FROM "+identitySchema+".auth_sessions WHERE token_digest=$1", digestA[:]).Scan(&revoked); err != nil || !revoked {
		t.Fatal("Identity revocation not durable")
	}
	// An unavailable Identity is not an authorization decision. During the
	// actual process outage neither an existing receipt nor a new write
	// may escape using a previously verified bearer.
	stopIdentity()
	const outagePath = "/v1/carts/store-a/checkout-intents/outage-checkout"
	for _, attempt := range []struct{ method, path, body string }{
		{"GET", path, ""}, {"GET", directory, ""}, {"POST", path, intentSelection},
		{"POST", outagePath, intentSelection},
		{"GET", parentPath, ""}, {"POST", parentPath, children},
	} {
		got := request(server.URL, attempt.method, attempt.path, successor, attempt.body, 503)
		if string(got) != "{\"error\":\"UNAUTHORIZED_OR_OWNER_UNAVAILABLE\"}\n" {
			t.Fatal("Identity outage did not fail closed")
		}
	}
	// Restart the actual owner against the same durable Identity database.
	// The successor may recover the original receipt, not mint a new one.
	startIdentity(successor)
	request(server.URL, "GET", outagePath, successor, "", 404)
	request(server.URL, "GET", path, tokenA, "", 401)
	request(server.URL, "GET", directory, tokenA, "", 401)
	server.Close()
	reopened := openDSH()
	defer reopened.Close()
	for _, method := range []string{"GET", "POST"} {
		body := ""
		if method == "POST" {
			body = intentSelection
		}
		got := request(reopened.URL, method, path, successor, body, 200)
		if !bytes.Equal(first, got) {
			t.Fatal("same verified actor cannot recover original receipt after HTTP restart")
		}
	}
	for _, attempt := range []struct{ method, body string }{{"GET", ""}, {"POST", children}} {
		if !bytes.Equal(parentBody, request(reopened.URL, attempt.method, parentPath, successor, attempt.body, 200)) {
			t.Fatal("successor session did not recover the original composition")
		}
	}
	request(reopened.URL, "GET", parentPath, tokenA, "", 401)
	request(reopened.URL, "POST", parentPath, tokenA, children, 401)
	var restored checkoutIntentPage
	if json.Unmarshal(request(reopened.URL, "GET", directory, successor, "", 200), &restored) != nil ||
		len(restored.Intents) != 1 || restored.Intents[0] != receipt {
		t.Fatal("cross-session directory failed")
	}
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal("independent DSH readback connection failed")
	}
	defer independent.Close()
	var count, distinctIDs int
	if err := independent.QueryRowContext(ctx, "SELECT count(*),count(DISTINCT checkout_id) FROM "+dshSchema+".checkout_intents").Scan(&count, &distinctIDs); err != nil || count != 3 || distinctIDs != 3 {
		t.Fatal("DSH intent cardinality not durable")
	}
	var parents, members, stockA, stockB int
	err = independent.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM "+dshSchema+".checkout_compositions), (SELECT count(*) FROM "+dshSchema+".checkout_composition_children WHERE parent_checkout_id=$1 AND actor_id=$2), (SELECT stock_units FROM "+dshSchema+".offers WHERE id='offer-a'), (SELECT stock_units FROM "+dshSchema+".offers WHERE id='offer-b')", parent.ParentCheckoutID, a).
		Scan(&parents, &members, &stockA, &stockB)
	if err != nil || parents != 1 || members != 2 || stockA != 10 || stockB != 8 {
		t.Fatal("composition changed owner cardinality or inventory")
	}
	t.Log("JOINED_CHECKOUT_INTENT_PASS identity_http=true logout=true identity_outage=true identity_restart=true actor_scope=true exact_recovery=true intents=3 parents=1 children=2 stock_unchanged=true")
	t.Run("CustomerAuthorityCancellation", func(t *testing.T) {
		// Inject cancellation after a genuine Identity HTTP observation.
		// The DSH handler and database remain real. Use a recorder at the
		// handler boundary to inspect the result even after the caller leaves.
		const missing = "/v1/carts/store-a/checkout-intents/canceled-missing"
		const before = "/v1/carts/store-a/checkout-intents/canceled-before"
		const after = "/v1/carts/store-a/checkout-intents/canceled-after"
		for _, tc := range []struct {
			name, method, path, body, code string
			cancelAt, status               int
		}{
			// The wire boundary rejects a pre-canceled request before any
			// authority lookup. Once dispatched, Scope owns settlement.
			{"no-dispatch", "GET", path, "", "INVALID_REQUEST", 0, 400},
			{"private-receipt", "GET", path, "", "UNAUTHORIZED_OR_OWNER_UNAVAILABLE", 2, 503},
			{"private-absence", "GET", missing, "", "UNAUTHORIZED_OR_OWNER_UNAVAILABLE", 2, 503},
			{"before-commit", "POST", before, intentSelection, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE", 2, 503},
			{"after-commit", "POST", after, intentSelection, "OPERATION_RESULT_UNKNOWN", 3, 503},
		} {
			t.Run(tc.name, func(t *testing.T) {
				requestContext, stop := context.WithCancel(ctx)
				defer stop()
				fault := &cancelAfterIdentityObservation{IdentitySessionHTTP: identity, cancelAt: tc.cancelAt, cancel: stop}
				h, err := mountCustomerRoutes(http.NewServeMux(), db, dshSchema, fault)
				if err != nil {
					t.Fatal(err)
				}
				req := httptest.NewRequestWithContext(requestContext, tc.method, tc.path, strings.NewReader(tc.body))
				req.Header.Set("Authorization", "Bearer "+successor)
				if tc.body != "" {
					req.Header.Set("Content-Type", "application/json")
				}
				if tc.cancelAt == 0 {
					stop()
				}
				w := httptest.NewRecorder()
				h.ServeHTTP(w, req)
				var errorBody map[string]string
				if w.Code != tc.status || json.Unmarshal(w.Body.Bytes(), &errorBody) != nil || len(errorBody) != 1 || errorBody["error"] != tc.code ||
					fault.calls != tc.cancelAt || requestContext.Err() == nil || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("canceled observation escaped: status=%d calls=%d expected=%d", w.Code, fault.calls, tc.cancelAt)
				}
			})
		}
		request(reopened.URL, "GET", before, successor, "", 404)
		recovered := request(reopened.URL, "GET", after, successor, "", 200)
		if !bytes.Equal(recovered, request(reopened.URL, "POST", after, successor, intentSelection, 200)) {
			t.Fatal("canceled acknowledged result did not recover the same immutable receipt")
		}
		request(reopened.URL, "GET", after, tokenB, "", 404)
		var committed, refused, total int
		if err := independent.QueryRowContext(ctx, "SELECT count(*) FILTER(WHERE operation_id='canceled-after' AND actor_id=$1), count(*) FILTER(WHERE operation_id='canceled-before'), count(*) FROM "+dshSchema+".checkout_intents", a).Scan(&committed, &refused, &total); err != nil || committed != 1 || refused != 0 || total != 4 {
			t.Fatalf("canceled write cardinality: committed=%d refused=%d total=%d err=%v", committed, refused, total, err)
		}
		t.Log("CUSTOMER_AUTHORITY_CANCELLATION_POSTGRES_PASS precommit=0 postcommit=1 exact_recovery=true foreign_denied=true identity_http=true")
	})
}

// The real owner returns before cancellation is injected, making the race
// deterministic without replacing the Identity response or the database.
type cancelAfterIdentityObservation struct {
	*identityaccess.IdentitySessionHTTP
	cancelAt, calls int
	cancel          context.CancelFunc
}

func (i *cancelAfterIdentityObservation) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	i.calls++
	actor, err := i.IdentitySessionHTTP.ResolveCurrentSession(ctx, token)
	if err == nil && i.calls == i.cancelAt {
		i.cancel()
	}
	return actor, err
}
