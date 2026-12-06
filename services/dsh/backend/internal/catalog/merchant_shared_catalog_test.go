package catalog

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

const sharedVariantPath = "/v1/stores/{storeID}/catalog/shared-variants"
const sharedOfferPath = "/v1/stores/{storeID}/catalog/shared-offers"

func sharedOfferRequest(t *testing.T, h http.Handler, path, token, body, origin string) *httptest.ResponseRecorder {
	t.Helper()
	router := http.NewServeMux()
	router.Handle("POST "+sharedOfferPath, h)
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(token))
	}
	if origin != "" {
		req.Header.Set("Origin", origin)
	}
	reply := httptest.NewRecorder()
	router.ServeHTTP(reply, req)
	if reply.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("private creation cacheable")
	}
	return reply
}

func TestMerchantSharedOfferHTTPAdmission(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	merchant := catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}
	base := "/v1/stores/store-a/catalog/shared-offers"
	const valid = `{"operationId":"attach-shared-0001","variantId":"variant-a","name":"Rice","priceYer":"100","stockUnits":0}`
	for _, tc := range []struct {
		name, path, token, body, origin string
		identity                        identityaccess.Sessions
		want                            int
	}{
		{"anonymous", base, "", valid, "", merchant, 401},
		{"query", base + "?q=x", "test", valid, "", merchant, 400},
		{"browser origin", base, "test", valid, "https://foreign.invalid", merchant, 400},
		{"missing quantity", base, "test", strings.Replace(valid, `,"stockUnits":0`, "", 1), "", merchant, 400},
		{"duplicate", base, "test", strings.Replace(valid, `"stockUnits":0`, `"stockUnits":0,"stockUnits":1`, 1), "", merchant, 400},
		{"unknown", base, "test", strings.Replace(valid, `"stockUnits":0`, `"stockUnits":0,"productId":"shared-p"`, 1), "", merchant, 400},
		{"negative", base, "test", strings.Replace(valid, `"stockUnits":0`, `"stockUnits":-1`, 1), "", merchant, 400},
		{"revoked", base, "test", valid, "", catalogTestIdentity{denied: true}, 401},
		{"operator", base, "test", valid, "", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 403},
		{"identity unavailable", base, "test", valid, "", catalogTestIdentity{failure: identityaccess.ErrIdentityUnavailable}, 503},
		{"database unavailable", base, "test", valid, "", merchant, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, err := NewMerchantSharedOfferHandler(&Catalog{identity: tc.identity, db: db, schema: "dsh_test_shared_http"})
			if err != nil {
				t.Fatal(err)
			}
			reply := sharedOfferRequest(t, h, tc.path, tc.token, tc.body, tc.origin)
			if reply.Code != tc.want {
				t.Fatalf("status=%d want=%d body=%s", reply.Code, tc.want, reply.Body.String())
			}
		})
	}
}

func sharedVariantRequest(t *testing.T, h http.Handler, path, token string) *httptest.ResponseRecorder {
	t.Helper()
	router := http.NewServeMux()
	router.Handle("GET "+sharedVariantPath, h)
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(token))
	}
	reply := httptest.NewRecorder()
	router.ServeHTTP(reply, req)
	if reply.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("private catalog selection cacheable")
	}
	return reply
}

func TestMerchantSharedCatalogAdmission(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	base := "/v1/stores/store-a/catalog/shared-variants"
	merchant := catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}
	for _, tc := range []struct {
		name, path, token string
		identity          identityaccess.Sessions
		want              int
	}{
		{"anonymous", base, "", merchant, 401},
		{"revoked", base, "test", catalogTestIdentity{denied: true}, 401},
		{"operator", base, "test", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 403},
		{"outage", base, "test", catalogTestIdentity{failure: identityaccess.ErrIdentityUnavailable}, 503},
		{"foreign status", base + "?status=published", "test", merchant, 400},
		{"malformed offer filter", base + "?status=offered&status=not-offered", "test", merchant, 400},
		{"foreign role with offer filter", base + "?status=offered", "test", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 403},
		{"duplicate", base + "?q=a&q=b", "test", merchant, 400},
		{"invalid UTF8", base + "?q=%FF", "test", merchant, 400},
		{"NUL", base + "?q=%00", "test", merchant, 400},
		{"oversize", base + "?q=" + strings.Repeat("x", 81), "test", merchant, 400},
		{"invalid limit", base + "?limit=51", "test", merchant, 400},
		{"invalid cursor", base + "?cursor=INVALID", "test", merchant, 400},
		{"malformed escape", base + "?q=%ZZ", "test", merchant, 400},
		{"unknown", base + "?barcode=123", "test", merchant, 400},
		{"empty question", base + "?", "test", merchant, 400},
		{"invalid store", "/v1/stores/INVALID/catalog/shared-variants", "test", merchant, 400},
		{"owner unavailable", base + "?q=Rice&limit=1", "test", merchant, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, err := NewMerchantSharedCatalogHandler(&Catalog{identity: tc.identity, db: db, schema: "dsh_test_shared_http"})
			if err != nil {
				t.Fatal(err)
			}
			res := sharedVariantRequest(t, h, tc.path, tc.token)
			if res.Code != tc.want {
				t.Fatalf("status=%d want=%d body=%s", res.Code, tc.want, res.Body.String())
			}
		})
	}
}

func testMerchantSharedCatalogRealPostgres(t *testing.T) {
	db, ctx, schema, dsn := testfixture.OrderabilityFixture(t, "shared_selection", 30*time.Second)
	for _, q := range []string{
		"INSERT INTO " + schema + ".service_cities(id,active) VALUES('sanaa',true)",
		"INSERT INTO " + schema + ".verticals(id,active) VALUES('grocery',true),('restaurant',true),('inactive',false)",
		"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES ('store-a','merchant-a','sanaa','grocery','MARKETPLACE','Owned',false),('store-b','merchant-b','sanaa','grocery','DIRECT','Foreign',false),('store-c','merchant-a','sanaa','restaurant','DIRECT','Restaurant',false),('store-d','merchant-a','sanaa','inactive','MARKETPLACE','Inactive',false)",
		"INSERT INTO " + schema + ".products(id,shared_vertical_id,name,active) VALUES('shared-a','grocery','Rice 1kg',true),('shared-b','grocery','Rice 2kg',true),('shared-inactive','grocery','Rice draft',false),('shared-other','restaurant','Rice restaurant',true),('shared-off','inactive','Rice inactive vertical',true)",
		"INSERT INTO " + schema + ".products(id,store_id,name,active) VALUES('private-a','store-a','Rice local',true),('private-b','store-b','Rice foreign private',true)",
		"INSERT INTO " + schema + ".variants(id,product_id,sellable,required_attributes_valid) VALUES('variant-a','shared-a',true,true),('variant-b','shared-b',true,true),('variant-draft','shared-inactive',true,true),('variant-disabled','shared-a',false,true),('variant-incomplete','shared-a',true,false),('variant-other','shared-other',true,true),('variant-off','shared-off',true,true),('variant-private-a','private-a',true,true),('variant-private-b','private-b',true,true)",
		"INSERT INTO " + schema + ".offers(id,store_id,product_id,variant_id,product_scope,shared_vertical_id,price_yer,stock_units) VALUES ('offer-a','store-a','shared-a','variant-a','SHARED','grocery',100,2),('offer-b','store-b','shared-b','variant-b','SHARED','grocery',200,3)",
	} {
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	merchant := catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}
	get := func(identity identityaccess.Sessions, path string, want int) MerchantSharedCatalogPage {
		t.Helper()
		h, err := NewMerchantSharedCatalogHandler(&Catalog{identity: identity, db: db, schema: schema})
		if err != nil {
			t.Fatal(err)
		}
		res := sharedVariantRequest(t, h, path, "test")
		if res.Code != want {
			t.Fatalf("status=%d want=%d body=%s", res.Code, want, res.Body.String())
		}
		var page MerchantSharedCatalogPage
		if want == 200 && json.Unmarshal(res.Body.Bytes(), &page) != nil {
			t.Fatal("invalid page")
		}
		return page
	}
	base := "/v1/stores/store-a/catalog/shared-variants"
	t.Run("OwnerTransactionDoesNotLeakOrInheritTemporaryScope", func(t *testing.T) {
		pool, err := sql.Open("postgres", dsn)
		if err != nil {
			t.Fatal("failed to open disposable pool")
		}
		defer pool.Close()
		pool.SetMaxOpenConns(1)
		var before, after string
		if err = pool.QueryRowContext(ctx, "SHOW search_path").Scan(&before); err != nil {
			t.Fatal(err)
		}
		if _, err = readMerchantSharedCatalog(ctx, pool, schema, "merchant-a", "store-a", 1, "", "", ""); err != nil {
			t.Fatal(err)
		}
		if err = pool.QueryRowContext(ctx, "SHOW search_path").Scan(&after); err != nil || after != before {
			t.Fatalf("owner namespace escaped the transaction: %v", err)
		}
		if _, err = pool.ExecContext(ctx, "CREATE TEMP TABLE owner_scope_probe (id integer)"); err != nil {
			t.Fatal(err)
		}
		if _, err = readMerchantSharedCatalog(ctx, pool, schema, "merchant-a", "store-a", 1, "", "", ""); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Fatalf("expected contaminated pooled connection to fail closed, got %v", err)
		}
		if err = pool.QueryRowContext(ctx, "SHOW search_path").Scan(&after); err != nil || after != before {
			t.Fatalf("rejected namespace escaped the transaction: %v", err)
		}
	})
	first := get(merchant, base+"?q=rice&limit=1", 200)
	if first.ActorID != "merchant-a" || first.StoreID != "store-a" || len(first.Items) != 1 || first.Items[0].VariantID != "variant-a" ||
		first.Items[0].ProductID != "shared-a" || first.Items[0].OfferID == nil || *first.Items[0].OfferID != "offer-a" || first.NextCursor != "variant-a" {
		t.Fatalf("first page %+v", first)
	}
	second := get(merchant, base+"?q=rice&limit=1&cursor=variant-a", 200)
	if len(second.Items) != 1 || second.Items[0].VariantID != "variant-b" || second.Items[0].OfferID != nil || second.NextCursor != "" {
		t.Fatalf("second page %+v", second)
	}
	if offered := get(merchant, base+"?q=rice&status=offered&limit=1", 200); len(offered.Items) != 1 ||
		offered.Items[0].OfferID == nil || *offered.Items[0].OfferID != "offer-a" || offered.NextCursor != "" {
		t.Fatalf("offered inventory scope %+v", offered)
	}
	if available := get(merchant, base+"?q=rice&status=not-offered&limit=1", 200); len(available.Items) != 1 ||
		available.Items[0].VariantID != "variant-b" || available.Items[0].OfferID != nil || available.NextCursor != "" {
		t.Fatalf("unoffered result excludes eligible variant from a later unfiltered page: %+v", available)
	}
	get(merchant, "/v1/stores/store-b/catalog/shared-variants?status=offered", 403)
	if empty := get(merchant, base+"?q=%25", 200); len(empty.Items) != 0 || empty.Items == nil {
		t.Fatalf("literal wildcard or empty shape: %+v", empty)
	}
	get(merchant, "/v1/stores/store-b/catalog/shared-variants", 403)
	get(merchant, "/v1/stores/missing/catalog/shared-variants", 403)
	if other := get(merchant, "/v1/stores/store-c/catalog/shared-variants", 200); len(other.Items) != 1 || other.Items[0].VariantID != "variant-other" {
		t.Fatalf("vertical scope %+v", other)
	}
	if inactive := get(merchant, "/v1/stores/store-d/catalog/shared-variants", 200); len(inactive.Items) != 0 {
		t.Fatalf("inactive vertical %+v", inactive)
	}
	get(&testfixture.ChangingMerchantIdentity{}, base, 401)
	registrar := &Catalog{identity: merchant, db: db, schema: schema}
	command := MerchantSharedOfferChange{OperationID: "shared-offer-0001", VariantID: "variant-b", Name: "Rice 2kg", PriceYER: "125", StockUnits: 7}
	for _, tc := range []struct {
		store, variant, name string
		want                 error
	}{
		{"store-b", "variant-b", "Rice 2kg", identityaccess.ErrForbidden},
		{"store-a", "variant-other", "Rice restaurant", ErrSharedVariantUnavailable},
		{"store-a", "variant-private-a", "Rice local", ErrSharedVariantUnavailable},
		{"store-a", "variant-draft", "Rice draft", ErrSharedVariantUnavailable},
		{"store-a", "variant-disabled", "Rice 1kg", ErrSharedVariantUnavailable},
		{"store-a", "variant-incomplete", "Rice 1kg", ErrSharedVariantUnavailable},
		{"store-a", "variant-b", "stale name", ErrSharedVariantUnavailable},
		{"store-a", "variant-a", "Rice 1kg", ErrSharedOfferExists},
	} {
		attempt := command
		attempt.VariantID, attempt.Name = tc.variant, tc.name
		if _, err := registrar.attachSharedCatalogVariant(ctx, storeaccess.NativeMerchantActor(registrar.identity, "test"), tc.store, attempt); !errors.Is(err, tc.want) {
			t.Fatalf("attachment denial %s/%s: %v, want %v", tc.store, tc.variant, err, tc.want)
		}
	}
	t.Run("AttachmentRechecksCandidateAfterWaitingForOwnerLock", func(t *testing.T) {
		pool, err := sql.Open("postgres", dsn)
		if err != nil {
			t.Fatal("failed to open disposable contender pool")
		}
		defer pool.Close()
		pool.SetMaxOpenConns(1)
		var pid int
		if err = pool.QueryRowContext(ctx, "SELECT pg_catalog.pg_backend_pid()").Scan(&pid); err != nil {
			t.Fatal(err)
		}
		writer, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer writer.Rollback()
		if _, err = writer.ExecContext(ctx, "UPDATE "+schema+".products SET name=$1 WHERE id=$2", "Retired display name", "shared-b"); err != nil {
			t.Fatal(err)
		}
		contender := &Catalog{identity: merchant, db: pool, schema: schema}
		attempt := command
		attempt.OperationID = "shared-offer-lock"
		waiting := make(chan error, 1)
		attemptCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
		defer cancel()
		go func() {
			_, e := contender.attachSharedCatalogVariant(attemptCtx, storeaccess.NativeMerchantActor(contender.identity, "test"), "store-a", attempt)
			waiting <- e
		}()
		for {
			var blocked bool
			if err := db.QueryRowContext(attemptCtx, "SELECT cardinality(pg_catalog.pg_blocking_pids($1)) > 0", pid).Scan(&blocked); err != nil {
				t.Fatalf("contender never reached owner lock: %v", err)
			}
			if blocked {
				break
			}
			select {
			case premature := <-waiting:
				t.Fatalf("attachment finished before owner decision: %v", premature)
			case <-time.After(10 * time.Millisecond):
			}
		}
		if err = writer.Commit(); err != nil {
			t.Fatal(err)
		}
		if err = <-waiting; !errors.Is(err, ErrSharedVariantUnavailable) {
			t.Fatalf("stale displayed name was not rejected: %v", err)
		}
		if _, err = db.ExecContext(ctx, "UPDATE "+schema+".products SET name=$1 WHERE id=$2", "Rice 2kg", "shared-b"); err != nil {
			t.Fatal(err)
		}
	})
	revoked := &Catalog{identity: &testfixture.ChangingMerchantIdentity{}, db: registrar.db, schema: registrar.schema}
	if _, err := revoked.attachSharedCatalogVariant(ctx, storeaccess.NativeMerchantActor(revoked.identity, "test"), "store-a", command); !errors.Is(err, storeaccess.ErrUnknownResult) {
		t.Fatalf("revoked attachment: %v", err)
	}
	type attemptResult struct {
		command MerchantSharedOfferChange
		receipt MerchantCatalogDraftResult
		err     error
	}
	start := make(chan struct{})
	results := make(chan attemptResult, 2)
	for _, operation := range []string{"shared-offer-0001", "shared-offer-0002"} {
		attempt := command
		attempt.OperationID = operation
		go func() {
			<-start
			receipt, err := registrar.attachSharedCatalogVariant(ctx, storeaccess.NativeMerchantActor(registrar.identity, "test"), "store-a", attempt)
			results <- attemptResult{attempt, receipt, err}
		}()
	}
	close(start)
	var winner attemptResult
	successes, conflicts := 0, 0
	for range 2 {
		result := <-results
		switch {
		case result.err == nil:
			successes++
			winner = result
		case errors.Is(result.err, ErrSharedOfferExists):
			conflicts++
		default:
			t.Fatal(result.err)
		}
	}
	if successes != 1 || conflicts != 1 {
		t.Fatalf("concurrent successes=%d conflicts=%d", successes, conflicts)
	}
	created := winner.receipt.Offer
	if winner.receipt.Replay || created.ProductID != "shared-b" || created.VariantID != "variant-b" ||
		created.ProductScope != "SHARED" || created.StoreID != "store-a" || created.Published || created.Available ||
		created.PriceYER != "125" || created.StockUnits != 7 || !created.ProductActive || !created.VariantSellable || !created.RequiredAttributesValid {
		t.Fatalf("unexpected receipt %+v", winner.receipt)
	}
	offered := get(merchant, base+"?status=offered&limit=1", 200)
	if len(offered.Items) != 1 || offered.NextCursor != "variant-a" {
		t.Fatalf("offered first page %+v", offered)
	}
	attached := get(merchant, base+"?status=offered&limit=1&cursor="+offered.NextCursor, 200)
	if len(attached.Items) != 1 || attached.Items[0].VariantID != "variant-b" ||
		attached.Items[0].OfferID == nil || *attached.Items[0].OfferID != created.ID || attached.NextCursor != "" {
		t.Fatalf("offered write readback %+v", attached)
	}
	if available := get(merchant, base+"?status=not-offered", 200); len(available.Items) != 0 || available.Items == nil {
		t.Fatalf("attachment did not remove the variant from the unoffered view: %+v", available)
	}
	changed := winner.command
	changed.PriceYER = "126"
	if _, err := registrar.attachSharedCatalogVariant(ctx, storeaccess.NativeMerchantActor(registrar.identity, "test"), "store-a", changed); !errors.Is(err, storeaccess.ErrOperationConflict) {
		t.Fatalf("changed replay: %v", err)
	}
	private := MerchantCatalogDraftChange{OperationID: winner.command.OperationID, Name: "Private", PriceYER: "1", StockUnits: 1}
	if _, err := registrar.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "test"), "store-a", private); !errors.Is(err, storeaccess.ErrOperationConflict) {
		t.Fatalf("cross-kind operation reuse: %v", err)
	}
	if _, err := db.ExecContext(ctx, "UPDATE "+schema+".products SET active=false,name='Retired rice' WHERE id='shared-b'"); err != nil {
		t.Fatal(err)
	}
	if current := get(merchant, base, 200); len(current.Items) != 1 || current.Items[0].VariantID != "variant-a" {
		t.Fatalf("retired product still selectable %+v", current)
	}
	h, err := NewMerchantSharedOfferHandler(registrar)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(winner.command)
	if err != nil {
		t.Fatal(err)
	}
	reply := sharedOfferRequest(t, h, "/v1/stores/store-a/catalog/shared-offers", "test", string(payload), "")
	var replay MerchantCatalogDraftResult
	if reply.Code != 200 || json.Unmarshal(reply.Body.Bytes(), &replay) != nil || !replay.Replay || replay.Offer != created {
		t.Fatalf("original HTTP replay %d %s", reply.Code, reply.Body.String())
	}
	newCommand := winner.command
	newCommand.OperationID = "shared-offer-0003"
	payload, err = json.Marshal(newCommand)
	if err != nil {
		t.Fatal(err)
	}
	reply = sharedOfferRequest(t, h, "/v1/stores/store-a/catalog/shared-offers", "test", string(payload), "")
	if reply.Code != 409 || !strings.Contains(reply.Body.String(), ErrSharedVariantUnavailable.Error()) {
		t.Fatalf("retired shared candidate %d %s", reply.Code, reply.Body.String())
	}
	var count, receipts, products, variants int
	if err := db.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM "+schema+".offers),(SELECT count(*) FROM "+schema+".catalog_draft_commands),(SELECT count(*) FROM "+schema+".products),(SELECT count(*) FROM "+schema+".variants)").Scan(&count, &receipts, &products, &variants); err != nil || count != 3 || receipts != 1 || products != 7 || variants != 9 {
		t.Fatalf("durable counts offers=%d receipts=%d products=%d variants=%d err=%v", count, receipts, products, variants, err)
	}
}

func TestMerchantSharedOfferValidation(t *testing.T) {
	valid := MerchantSharedOfferChange{OperationID: "shared-offer-0001", VariantID: "variant-b", Name: "Rice", PriceYER: "9223372036854775807", StockUnits: 2147483647}
	if price, err := validateSharedOffer(valid); err != nil || price != 9223372036854775807 {
		t.Fatalf("valid command: %d %v", price, err)
	}
	for _, change := range []func(*MerchantSharedOfferChange){
		func(c *MerchantSharedOfferChange) { c.VariantID = "../bad" },
		func(c *MerchantSharedOfferChange) { c.Name = " Rice" },
		func(c *MerchantSharedOfferChange) { c.Name = "" },
		func(c *MerchantSharedOfferChange) { c.OperationID = "short" },
		func(c *MerchantSharedOfferChange) { c.PriceYER = "9223372036854775808" },
		func(c *MerchantSharedOfferChange) { c.PriceYER = "0" },
		func(c *MerchantSharedOfferChange) { c.StockUnits = 2147483648 },
		func(c *MerchantSharedOfferChange) { c.StockUnits = -1 },
	} {
		input := valid
		change(&input)
		if _, err := validateSharedOffer(input); !errors.Is(err, ErrInvalidCatalogChange) {
			t.Fatalf("invalid command admitted %+v", input)
		}
	}
}
