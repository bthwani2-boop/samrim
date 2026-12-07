package catalog

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"github.com/lib/pq"
)

type catalogTestIdentity struct {
	actor   identityaccess.VerifiedActor
	denied  bool
	failure error
}

func (x catalogTestIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	if x.failure != nil {
		return identityaccess.VerifiedActor{}, x.failure
	}
	if x.denied {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return x.actor, nil
}
func (catalogTestIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	return identityaccess.ErrForbidden
}

// Selector validation is independent of a database, and must occur before
// any attempt to read an owner Store or return draft records.
func TestMerchantCatalogSelectorsAndAuthentication(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	checks := []struct {
		name, path, token string
		identity          identityaccess.Sessions
		expected          int
	}{
		{"missing bearer", "/v1/stores/store-one/catalog", "", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, 401},
		{"revoked bearer", "/v1/stores/store-one/catalog", "synthetic", catalogTestIdentity{denied: true}, 401},
		{"revoked search", "/v1/stores/store-one/catalog?q=Draft&limit=1&cursor=of-a", "synthetic", catalogTestIdentity{denied: true}, 401},
		{"revoked valid status", "/v1/stores/store-one/catalog?status=stockout&limit=1&cursor=of-a", "synthetic", catalogTestIdentity{denied: true}, 401},
		{"duplicate status", "/v1/stores/store-one/catalog?status=published&status=stockout", "synthetic", catalogTestIdentity{denied: true}, 400},
		{"invalid status", "/v1/stores/store-one/catalog?status=unknown", "synthetic", catalogTestIdentity{denied: true}, 400},
		{"empty status", "/v1/stores/store-one/catalog?status=", "synthetic", catalogTestIdentity{denied: true}, 400},
		{"duplicate search", "/v1/stores/store-one/catalog?q=a&q=b", "synthetic", catalogTestIdentity{denied: true}, 400},
		{"invalid UTF8 search", "/v1/stores/store-one/catalog?q=%FF", "synthetic", catalogTestIdentity{denied: true}, 400},
		{"NUL search", "/v1/stores/store-one/catalog?q=%00", "synthetic", catalogTestIdentity{denied: true}, 400},
		{"long search", "/v1/stores/store-one/catalog?q=" + strings.Repeat("a", 81), "synthetic", catalogTestIdentity{denied: true}, 400},
		{"operator without store access", "/v1/stores/store-one/catalog", "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 403},
		{"identity outage", "/v1/stores/store-one/catalog", "synthetic", catalogTestIdentity{failure: identityaccess.ErrIdentityUnavailable}, 503},
		{"invalid store id", "/v1/stores/INVALID/catalog", "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, 400},
		{"duplicate cursor", "/v1/stores/store-one/catalog?cursor=a&cursor=b", "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, 400},
		{"unknown selector", "/v1/stores/store-one/catalog?actorId=merchant-b", "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, 400},
		{"bad limit", "/v1/stores/store-one/catalog?limit=51", "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, 400},
		{"bad zero-padding", "/v1/stores/store-one/catalog?limit=02", "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, 400},
		{"malformed escape", "/v1/stores/store-one/catalog?cursor=%ZZ", "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, 400},
	}
	for _, tc := range checks {
		t.Run(tc.name, func(t *testing.T) {
			handler, err := NewMerchantCatalogHandler(&Catalog{identity: tc.identity, db: db, schema: "dsh_test_catalog_http"})
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest("GET", tc.path, nil)
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
			}
			reply := httptest.NewRecorder()
			router := http.NewServeMux()
			router.Handle("GET /v1/stores/{storeID}/catalog", handler)
			router.ServeHTTP(reply, req)
			if reply.Code != tc.expected || reply.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("response %d expected %d: %s", reply.Code, tc.expected, reply.Body.String())
			}
		})
	}
	if _, err := NewMerchantCatalogHandler(&Catalog{identity: nil, db: db, schema: "dsh_test_catalog_http"}); err == nil {
		t.Fatal("nil Identity admitted")
	}
	if _, err := NewMerchantCatalogHandler(&Catalog{identity: catalogTestIdentity{}, db: nil, schema: "dsh_test_catalog_http"}); err == nil {
		t.Fatal("nil database admitted")
	}
	if _, err := NewMerchantCatalogHandler(&Catalog{identity: catalogTestIdentity{}, db: db, schema: "not-valid!"}); err == nil {
		t.Fatal("invalid schema admitted")
	}
	handler, _ := NewMerchantCatalogHandler(&Catalog{identity: catalogTestIdentity{}, db: db, schema: "dsh_test_catalog_http"})
	for _, method := range []string{"HEAD", "DELETE", "POST"} {
		req := httptest.NewRequest(method, "/v1/stores/store-one/catalog", nil)
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, req)
		if result.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s returned %d", method, result.Code)
		}
	}
}

func TestCatalogDraftNumericBoundaries(t *testing.T) {
	for _, value := range [][2]int64{{1, 0}, {jsonwire.MaxExactInteger, maxCatalogStockUnits}} {
		if !validCatalogDraftNumbers(value[0], value[1]) {
			t.Fatalf("valid catalog numeric boundary rejected: version=%d stock=%d", value[0], value[1])
		}
	}
	for _, value := range [][2]int64{{0, 0}, {jsonwire.MaxExactInteger + 1, 0}, {1, -1}, {1, maxCatalogStockUnits + 1}} {
		if validCatalogDraftNumbers(value[0], value[1]) {
			t.Fatalf("invalid catalog numeric boundary admitted: version=%d stock=%d", value[0], value[1])
		}
	}
	if !jsonwire.ValidExpectedVersion(1) || !jsonwire.ValidExpectedVersion(jsonwire.MaxExactInteger-1) ||
		jsonwire.ValidExpectedVersion(0) || jsonwire.ValidExpectedVersion(jsonwire.MaxExactInteger) {
		t.Fatal("catalog expected-version domain does not leave one safe result version")
	}
	if !validMerchantInventorySummary(MerchantInventorySummary{
		TotalOffers: jsonwire.MaxExactInteger, PublishedOffers: jsonwire.MaxExactInteger, AvailableOffers: jsonwire.MaxExactInteger,
	}) {
		t.Fatal("maximum safe catalog counter summary rejected")
	}
	for _, summary := range []MerchantInventorySummary{
		{TotalOffers: jsonwire.MaxExactInteger + 1},
		{TotalOffers: 1, PublishedOffers: 2},
		{TotalOffers: 2, PublishedOffers: 1, AvailableOffers: 2},
		{TotalOffers: 2, PublishedOffers: 2, AvailableOffers: 1, UnavailableOffers: 0},
		{TotalOffers: 1, PublishedOffers: 1, UnavailableOffers: 1, StockoutOffers: 2},
	} {
		if validMerchantInventorySummary(summary) {
			t.Fatalf("invalid inventory counter summary admitted: %+v", summary)
		}
	}
	draft := MerchantCatalogDraftChange{OperationID: "domain-test-001", Name: "Draft", PriceYER: "1", StockUnits: maxCatalogStockUnits}
	if _, _, err := validateMerchantCatalogDraft(draft); err != nil {
		t.Fatalf("maximum PostgreSQL integer stock rejected: %v", err)
	}
	draft.StockUnits++
	if _, _, err := validateMerchantCatalogDraft(draft); !errors.Is(err, ErrInvalidCatalogChange) {
		t.Fatalf("stock above PostgreSQL integer range admitted: %v", err)
	}
	edit := MerchantCatalogDraftEditChange{OperationID: "domain-edit-001", ExpectedVersion: jsonwire.MaxExactInteger - 1, Name: "Draft", PriceYER: "1", StockUnits: 0}
	if _, _, err := validateMerchantCatalogEdit(edit); err != nil {
		t.Fatalf("maximum safe result version rejected: %v", err)
	}
	edit.ExpectedVersion++
	if _, _, err := validateMerchantCatalogEdit(edit); !errors.Is(err, ErrInvalidCatalogChange) {
		t.Fatalf("edit expected version with unsafe successor admitted: %v", err)
	}
}

func TestMerchantCatalogReadActorAdmission(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, route := range []struct {
		name      string
		path      string
		construct func(*Catalog) (http.Handler, error)
	}{
		{"catalog", "/v1/stores/{storeID}/catalog", NewMerchantCatalogHandler},
		{"inventory", "/v1/stores/{storeID}/inventory-summary", NewMerchantInventorySummaryHandler},
		{"history", "/v1/stores/{storeID}/catalog/{offerID}/draft-history", NewMerchantCatalogDraftHistoryHandler},
	} {
		for _, tc := range []struct {
			name, subject string
			role          identityaccess.ActorRole
			want          int
		}{
			{"empty", "", identityaccess.MerchantRole, 401},
			{"leading-space", " merchant", identityaccess.MerchantRole, 401},
			{"embedded-control", "merchant\u0001", identityaccess.MerchantRole, 401},
			{"nul", "merchant\x00x", identityaccess.MerchantRole, 401},
			{"invalid-utf8", "merchant\xff", identityaccess.MerchantRole, 401},
			{"oversize-ascii", strings.Repeat("a", 129), identityaccess.MerchantRole, 401},
			{"oversize-utf8", strings.Repeat("ش", 65), identityaccess.MerchantRole, 401},
			{"exact-byte-boundary", strings.Repeat("ش", 64), identityaccess.MerchantRole, 503},
			{"valid-ascii", "merchant-a", identityaccess.MerchantRole, 503},
			{"wrong-role", "operator-a", identityaccess.OperatorRole, 403},
		} {
			t.Run(route.name+"/"+tc.name, func(t *testing.T) {
				h, err := route.construct(&Catalog{identity: catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: tc.subject, Role: tc.role}}, db: db, schema: "dsh_test_catalog_actor"})
				if err != nil {
					t.Fatal(err)
				}
				mux := http.NewServeMux()
				mux.Handle("GET "+route.path, h)
				path := strings.NewReplacer("{storeID}", "store-a", "{offerID}", "offer-a").Replace(route.path)
				req := httptest.NewRequest("GET", path, nil)
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
				reply := httptest.NewRecorder()
				mux.ServeHTTP(reply, req)
				if reply.Code != tc.want || reply.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("got %d want %d: %s", reply.Code, tc.want, reply.Body.String())
				}
			})
		}
	}
}

func TestMerchantCatalogWriteConfirmsOriginalActor(t *testing.T) {
	for _, tc := range []struct {
		name     string
		identity catalogTestIdentity
		want     error
	}{
		{"same actor", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, nil},
		{"changed actor", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}}, storeaccess.ErrUnknownResult},
		{"revoked", catalogTestIdentity{denied: true}, storeaccess.ErrUnknownResult},
		{"changed role", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: "customer"}}, storeaccess.ErrUnknownResult},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := confirmMerchantCatalogActor(t.Context(), storeaccess.NativeMerchantActor(tc.identity, "synthetic"), "merchant-a"); !errors.Is(err, tc.want) {
				t.Fatalf("actor confirmation: got %v, want %v", err, tc.want)
			}
		})
	}
}

func TestCatalogDraftEditProjectionUsesDurableOwnerState(t *testing.T) {
	base := MerchantCatalogOffer{DraftVersion: 1}
	cases := []struct {
		name    string
		offer   MerchantCatalogOffer
		created bool
		want    bool
	}{
		{"original draft", base, true, true},
		{"legacy inactive", base, false, false},
		{"shared", MerchantCatalogOffer{DraftVersion: 1, ProductScope: "SHARED"}, true, false},
		{"active", MerchantCatalogOffer{DraftVersion: 1, ProductActive: true}, true, false},
		{"sellable", MerchantCatalogOffer{DraftVersion: 1, VariantSellable: true}, true, false},
		{"valid attributes", MerchantCatalogOffer{DraftVersion: 1, RequiredAttributesValid: true}, true, false},
		{"published", MerchantCatalogOffer{DraftVersion: 1, Published: true}, true, false},
		{"available", MerchantCatalogOffer{DraftVersion: 1, Available: true}, true, false},
		{"terminal", MerchantCatalogOffer{DraftVersion: jsonwire.MaxExactInteger}, true, false},
		{"invalid version", MerchantCatalogOffer{}, true, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := catalogDraftEditable(tc.offer, tc.created); got != tc.want {
				t.Fatalf("owner edit decision=%v, want %v", got, tc.want)
			}
		})
	}
}

func TestMerchantCatalogRealPostgresOwnerReadback(t *testing.T) {
	t.Run("SharedVariantAttachment", testMerchantSharedCatalogRealPostgres)
	t.Run("OneOfferPerStoreVariant", func(t *testing.T) {
		db, ctx, schema, _ := testfixture.OrderabilityFixture(t, "offer_unique", 30*time.Second)
		for _, q := range []string{
			"INSERT INTO " + schema + ".service_cities(id,active) VALUES('sanaa',true)",
			"INSERT INTO " + schema + ".verticals(id,active) VALUES('grocery',true)",
			"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES ('unique-a','merchant-a','sanaa','grocery','MARKETPLACE','First',false),('unique-b','merchant-b','sanaa','grocery','DIRECT','Second',false)",
			"INSERT INTO " + schema + ".products(id,shared_vertical_id,name,active) VALUES('shared-p','grocery','Shared',true)",
			"INSERT INTO " + schema + ".products(id,store_id,name,active) VALUES('private-p','unique-a','Private',true)",
			"INSERT INTO " + schema + ".variants(id,product_id,sellable,required_attributes_valid) VALUES('shared-v','shared-p',true,true),('shared-v2','shared-p',true,true),('private-v','private-p',true,true)",
		} {
			if _, err := db.ExecContext(ctx, q); err != nil {
				t.Fatal(err)
			}
		}
		insert := func(id, store, product, variant, scope string, vertical any, price, stock int) error {
			_, err := db.ExecContext(ctx, "INSERT INTO "+schema+".offers(id,store_id,product_id,variant_id,product_scope,shared_vertical_id,price_yer,stock_units) VALUES($1,$2,$3,$4,$5,$6,$7,$8)", id, store, product, variant, scope, vertical, price, stock)
			return err
		}
		isDuplicate := func(err error) bool {
			var pg *pq.Error
			return errors.As(err, &pg) && pg.Code == "23505" && pg.Constraint == "offers_store_variant_unique"
		}
		start := make(chan struct{})
		results := make(chan error, 2)
		for _, id := range []string{"shared-first", "shared-second"} {
			go func(id string) {
				<-start
				results <- insert(id, "unique-a", "shared-p", "shared-v", "SHARED", "grocery", 100, 5)
			}(id)
		}
		close(start)
		successes, duplicates := 0, 0
		for range 2 {
			err := <-results
			switch {
			case err == nil:
				successes++
			case isDuplicate(err):
				duplicates++
			default:
				t.Fatalf("unexpected offer insert result: %v", err)
			}
		}
		if successes != 1 || duplicates != 1 {
			t.Fatalf("concurrent same-store variant writes: successes=%d duplicates=%d; want 1 each", successes, duplicates)
		}
		if err := insert("shared-other-store", "unique-b", "shared-p", "shared-v", "SHARED", "grocery", 250, 9); err != nil {
			t.Fatal(err)
		}
		if err := insert("shared-other-variant", "unique-a", "shared-p", "shared-v2", "SHARED", "grocery", 300, 6); err != nil {
			t.Fatal(err)
		}
		if err := insert("private-first", "unique-a", "private-p", "private-v", "STORE_SCOPED", nil, 90, 2); err != nil {
			t.Fatal(err)
		}
		if err := insert("private-duplicate", "unique-a", "private-p", "private-v", "STORE_SCOPED", nil, 91, 3); !isDuplicate(err) {
			t.Fatalf("same-store private variant duplicate: %v", err)
		}
		var count, price, stock int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".offers").Scan(&count); err != nil || count != 4 {
			t.Fatalf("durable offer count=%d err=%v", count, err)
		}
		if err := db.QueryRowContext(ctx, "SELECT price_yer,stock_units FROM "+schema+".offers WHERE store_id='unique-b' AND variant_id='shared-v'").Scan(&price, &stock); err != nil || price != 250 || stock != 9 {
			t.Fatalf("independent store terms: price=%d stock=%d err=%v", price, stock, err)
		}
		// Creation receipts must bind one actual StoreOffer pair.
		insertReceipt := func(store, operation string) error {
			_, err := db.ExecContext(ctx, "INSERT INTO "+schema+".catalog_draft_commands(actor_id,operation_id,request_hash,store_id,offer_id) VALUES('merchant-a',$1,repeat('a',64),$2,'private-first')", operation, store)
			return err
		}
		var mismatch *pq.Error
		if err := insertReceipt("unique-b", "wrong-store-0001"); !errors.As(err, &mismatch) || mismatch.Code != "23503" || mismatch.Constraint != "catalog_draft_offer_store_fk" {
			t.Fatalf("cross-Store creation receipt: %v", err)
		}
		if err := insertReceipt("unique-a", "valid-store-0001"); err != nil {
			t.Fatalf("valid creation receipt: %v", err)
		}
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_draft_commands").Scan(&count); err != nil || count != 1 {
			t.Fatalf("durable receipt count=%d err=%v", count, err)
		}
	})
	db, ctx, schema, dsn := testfixture.OrderabilityFixture(t, "catalog", 30*time.Second)
	statements := []string{
		"INSERT INTO " + schema + ".service_cities(id,active) VALUES('sanaa',true)",
		"INSERT INTO " + schema + ".verticals(id,active) VALUES('grocery',true)",
		"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES ('catalog-a','merchant-a','sanaa','grocery','MARKETPLACE','Owned',false),('catalog-b','merchant-b','sanaa','grocery','DIRECT','Foreign',false)",
		"INSERT INTO " + schema + ".products(id,store_id,name,active) VALUES('p-a','catalog-a','Draft',false),('p-b','catalog-a','Listed',true),('p-foreign','catalog-b','Private',false)",
		"INSERT INTO " + schema + ".variants(id,product_id,sellable,required_attributes_valid) VALUES('v-a','p-a',false,false),('v-b','p-b',true,true),('v-foreign','p-foreign',false,false)",
		"INSERT INTO " + schema + ".offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units) VALUES('of-a','catalog-a','p-a','v-a',false,false,1200,0),('of-b','catalog-a','p-b','v-b',true,true,1500,7),('of-foreign','catalog-b','p-foreign','v-foreign',false,false,99,0)",
	}
	for _, q := range statements {
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	// A missing owner schema must never resolve catalog relations in pg_temp.
	shadow, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer shadow.Close()
	shadow.SetMaxOpenConns(1)
	for _, relation := range []string{"stores", "offers", "products", "variants"} {
		if _, err := shadow.ExecContext(ctx, "CREATE TEMP TABLE "+relation+" AS SELECT * FROM "+schema+"."+relation); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := readMerchantCatalog(ctx, shadow, schema+"_missing", "merchant-a", "catalog-a", 20, "", "", ""); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("missing schema catalog shadow must fail closed: %v", err)
	}
	if _, err := readMerchantInventorySummary(ctx, shadow, schema+"_missing", "merchant-a", "catalog-a"); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("missing schema summary shadow must fail closed: %v", err)
	}

	merchant := catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}
	// The command boundary must reject an absent owner even when a connection
	// contains a complete temporary imitation of the catalog.
	if _, err := shadow.ExecContext(ctx, "CREATE TEMP TABLE catalog_draft_commands AS SELECT * FROM "+schema+".catalog_draft_commands"); err != nil {
		t.Fatal(err)
	}
	shadowRegistrar := &Catalog{identity: merchant, db: shadow, schema: schema + "_missing"}
	shadowCommand := MerchantCatalogDraftChange{OperationID: "shadow-create-0001", Name: "Shadow draft", PriceYER: "100", StockUnits: 1}
	if _, err := shadowRegistrar.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(shadowRegistrar.identity, "synthetic"), "catalog-a", shadowCommand); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("missing owner catalog command must fail closed: %v", err)
	}
	shadowEdit := MerchantCatalogDraftEditChange{OperationID: "shadow-edit-0001", ExpectedVersion: 1, Name: "Shadow edit", PriceYER: "200", StockUnits: 2}
	if _, err := shadowRegistrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(shadowRegistrar.identity, "synthetic"), "catalog-a", "of-a", shadowEdit); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("missing owner catalog edit must fail closed: %v", err)
	}
	if _, err := shadowRegistrar.catalogImport(ctx, storeaccess.NativeMerchantActor(shadowRegistrar.identity, "synthetic"), "catalog-a", "shadow-import-0001", nil, false, 0); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("missing owner catalog import must fail closed: %v", err)
	}
	// A valid owner must also reject a contaminated command connection, rather than
	// select a temporary relation when any owner relation is absent.
	shadowRegistrar.schema = schema
	if _, err := shadowRegistrar.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(shadowRegistrar.identity, "synthetic"), "catalog-a", shadowCommand); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("contaminated owner catalog command must fail closed: %v", err)
	}
	if _, err := shadowRegistrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(shadowRegistrar.identity, "synthetic"), "catalog-a", "of-a", shadowEdit); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("contaminated owner catalog edit must fail closed: %v", err)
	}
	if _, err := shadowRegistrar.catalogImport(ctx, storeaccess.NativeMerchantActor(shadowRegistrar.identity, "synthetic"), "catalog-a", "shadow-import-0001", nil, false, 0); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("contaminated owner catalog import must fail closed: %v", err)
	}
	var shadowCount int
	if err := shadow.QueryRowContext(ctx, "SELECT count(*) FROM pg_temp.catalog_draft_commands").Scan(&shadowCount); err != nil || shadowCount != 0 {
		t.Fatalf("unexpected temporary command write: count=%d error=%v", shadowCount, err)
	}

	handler, err := NewMerchantCatalogHandler(&Catalog{identity: merchant, db: db, schema: schema})
	if err != nil {
		t.Fatal(err)
	}
	get := func(h http.Handler, path string) (int, MerchantCatalogPage) {
		t.Helper()
		req := httptest.NewRequest("GET", path, nil)
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		req.Header.Set("X-Actor-ID", "merchant-b") // forged actor never changes DB scope
		result := httptest.NewRecorder()
		router := http.NewServeMux()
		router.Handle("GET /v1/stores/{storeID}/catalog", h)
		router.ServeHTTP(result, req)
		var page MerchantCatalogPage
		if result.Code == 200 && json.Unmarshal(result.Body.Bytes(), &page) != nil {
			t.Fatalf("invalid JSON: %s", result.Body.String())
		}
		if result.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("private catalog cacheable")
		}
		return result.Code, page
	}
	status, first := get(handler, "/v1/stores/catalog-a/catalog?limit=1")
	if status != 200 || first.ActorID != "merchant-a" || len(first.Items) != 1 ||
		first.Items[0].ID != "of-a" || first.Items[0].Published || first.Items[0].ProductActive || first.Items[0].DraftEditable ||
		first.NextCursor != "of-a" {
		t.Fatalf("draft page not authorized: %d %+v", status, first)
	}
	// The complete summary must be independent of the currently paginated rows.
	getSummary := func(identity identityaccess.Sessions, path string, bearer string) (int, MerchantInventorySummary) {
		t.Helper()
		h, e := NewMerchantInventorySummaryHandler(&Catalog{identity: identity, db: db, schema: schema})
		if e != nil {
			t.Fatal(e)
		}
		req := httptest.NewRequest("GET", path, nil)
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(bearer))
		}
		req.Header.Set("X-Actor-ID", "merchant-b")
		result := httptest.NewRecorder()
		router := http.NewServeMux()
		router.Handle("GET /v1/stores/{storeID}/inventory-summary", h)
		router.ServeHTTP(result, req)
		var value MerchantInventorySummary
		if result.Code == 200 && json.Unmarshal(result.Body.Bytes(), &value) != nil {
			t.Fatalf("invalid summary JSON: %s", result.Body.String())
		}
		if result.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable summary")
		}
		return result.Code, value
	}
	const summaryPath = "/v1/stores/catalog-a/inventory-summary"
	status, summary := getSummary(merchant, summaryPath, "synthetic")
	if status != 200 || summary != (MerchantInventorySummary{ActorID: "merchant-a", StoreID: "catalog-a", TotalOffers: 2, PublishedOffers: 1, AvailableOffers: 1}) {
		t.Fatalf("summary not scoped or complete: %d %+v", status, summary)
	}
	for _, tc := range []struct {
		identity     identityaccess.Sessions
		path, bearer string
		status       int
	}{
		{merchant, summaryPath, "", 401},
		{merchant, "/v1/stores/catalog-b/inventory-summary", "synthetic", 403},
		{merchant, summaryPath + "?limit=1", "synthetic", 400},
		{catalogTestIdentity{denied: true}, summaryPath, "synthetic", 401},
		{&testfixture.ChangingMerchantIdentity{}, summaryPath, "synthetic", 401},
	} {
		if code, _ := getSummary(tc.identity, tc.path, tc.bearer); code != tc.status {
			t.Fatalf("summary denial: %d expected %d", code, tc.status)
		}
	}
	// A published stockout is unavailable; a zero-stock draft is not counted as published stockout.
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".offers SET stock_units=0 WHERE id='of-b'"); err != nil {
		t.Fatal(err)
	}
	status, summary = getSummary(merchant, summaryPath, "synthetic")
	if status != 200 || summary.PublishedOffers != 1 || summary.AvailableOffers != 0 || summary.UnavailableOffers != 1 || summary.StockoutOffers != 1 {
		t.Fatalf("stockout not reflected: %d %+v", status, summary)
	}
	for _, selector := range []string{"stockout", "unavailable"} {
		code, page := get(handler, "/v1/stores/catalog-a/catalog?status="+selector)
		if code != 200 || len(page.Items) != 1 || page.Items[0].ID != "of-b" {
			t.Fatalf("published stockout filter %s: %d %+v", selector, code, page)
		}
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".offers SET stock_units=7 WHERE id='of-b'"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ selector, want string }{
		{"published", "of-b"}, {"unpublished", "of-a"}, {"available", "of-b"},
		{"unavailable", ""}, {"stockout", ""},
	} {
		code, page := get(handler, "/v1/stores/catalog-a/catalog?limit=1&status="+tc.selector)
		if code != 200 || page.NextCursor != "" || (tc.want == "" && len(page.Items) != 0) ||
			(tc.want != "" && (len(page.Items) != 1 || page.Items[0].ID != tc.want)) {
			t.Fatalf("owner filter %s: %d %+v", tc.selector, code, page)
		}
	}
	if code, page := get(handler, "/v1/stores/catalog-a/catalog?status=published&q=Draft"); code != 200 || len(page.Items) != 0 {
		t.Fatalf("combined status/name mismatch: %d %+v", code, page)
	}
	if code, _ := get(handler, "/v1/stores/catalog-b/catalog?status=unpublished"); code != 403 {
		t.Fatalf("foreign status filter: %d", code)
	}
	status, second := get(handler, "/v1/stores/catalog-a/catalog?limit=1&cursor=of-a")
	if status != 200 || len(second.Items) != 1 || second.Items[0].ID != "of-b" ||
		second.NextCursor != "" || second.Items[0].PriceYER != "1500" {
		t.Fatalf("next page mismatch: %d %+v", status, second)
	}
	status, filtered := get(handler, "/v1/stores/catalog-a/catalog?q=drAFt")
	if status != 200 || len(filtered.Items) != 1 || filtered.Items[0].ID != "of-a" {
		t.Fatalf("private name search mismatch: %d %+v", status, filtered)
	}
	for _, query := range []string{"%25", "Private"} {
		status, empty := get(handler, "/v1/stores/catalog-a/catalog?q="+query)
		if status != 200 || len(empty.Items) != 0 {
			t.Fatalf("literal or foreign search leaked: %d %+v", status, empty)
		}
	}
	if status, _ = get(handler, "/v1/stores/catalog-b/catalog?q=Private"); status != 403 {
		t.Fatalf("foreign Store search returned %d", status)
	}
	if status, _ = get(handler, "/v1/stores/catalog-b/catalog"); status != 403 {
		t.Fatalf("foreign Store returned %d", status)
	}
	revoked, _ := NewMerchantCatalogHandler(&Catalog{identity: catalogTestIdentity{denied: true}, db: db, schema: schema})
	if status, _ = get(revoked, "/v1/stores/catalog-a/catalog"); status != 401 {
		t.Fatalf("revoked session read %d", status)
	}
	switched, _ := NewMerchantCatalogHandler(&Catalog{identity: &testfixture.ChangingMerchantIdentity{}, db: db, schema: schema})
	if status, _ = get(switched, "/v1/stores/catalog-a/catalog"); status != 401 {
		t.Fatalf("revoked during read returned %d", status)
	}
	// Independent owner SQL connection verifies no extra Product/Offer writes.
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	var rows int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".offers WHERE store_id='catalog-a'").Scan(&rows); err != nil || rows != 2 {
		t.Fatalf("owner data unexpectedly changed: count=%d err=%v", rows, err)
	}

	registrar := &Catalog{identity: merchant, db: db, schema: schema}
	command := MerchantCatalogDraftChange{
		OperationID: "create-draft-0001", Name: "  مسودة جديدة  ", PriceYER: "2300", StockUnits: 4,
	}
	responses := make(chan MerchantCatalogDraftResult, 12)
	errorsFound := make(chan error, 12)
	var group sync.WaitGroup
	for i := 0; i < 12; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			value, e := registrar.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", command)
			if e != nil {
				errorsFound <- e
				return
			}
			responses <- value
		}()
	}
	group.Wait()
	close(responses)
	close(errorsFound)
	for e := range errorsFound {
		t.Errorf("idempotent concurrent draft failed: %v", e)
	}
	var draftOfferID string
	created, replayed := 0, 0
	for value := range responses {
		if value.Offer.StoreID != "catalog-a" || value.Offer.Name != "مسودة جديدة" ||
			value.Offer.PriceYER != "2300" || value.Offer.Published || value.Offer.Available || !value.Offer.DraftEditable ||
			value.Offer.ProductActive || value.Offer.VariantSellable || value.Offer.RequiredAttributesValid {
			t.Fatalf("unsafe published draft: %+v", value)
		}
		if draftOfferID != "" && draftOfferID != value.Offer.ID {
			t.Fatalf("duplicate draft generated: %s vs %s", draftOfferID, value.Offer.ID)
		}
		draftOfferID = value.Offer.ID
		if value.Replay {
			replayed++
		} else {
			created++
		}
	}
	projection, e := readMerchantCatalog(ctx, db, schema, "merchant-a", "catalog-a", 50, "", "", "")
	if e != nil {
		t.Fatal(e)
	}
	decisions := map[string]bool{}
	for _, item := range projection.Items {
		decisions[item.ID] = item.DraftEditable
	}
	if len(decisions) != 3 || !decisions[draftOfferID] || decisions["of-a"] || decisions["of-b"] {
		t.Fatalf("private catalog disagrees with original creation provenance: %+v", decisions)
	}
	if created != 1 || replayed != 11 {
		t.Fatalf("expected one write, 11 replays; created=%d replay=%d", created, replayed)
	}
	conflict := command
	conflict.PriceYER = "9999"
	if _, e := registrar.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", conflict); !errors.Is(e, storeaccess.ErrOperationConflict) {
		t.Fatalf("operation key reused with different price: %v", e)
	}
	if _, e := registrar.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-b", command); !errors.Is(e, identityaccess.ErrForbidden) {
		t.Fatalf("another Store created draft: %v", e)
	}
	otherRegistrar := &Catalog{identity: catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}},
		db: db, schema: schema}
	if _, e := otherRegistrar.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(otherRegistrar.identity, "synthetic"), "catalog-a", command); !errors.Is(e, identityaccess.ErrForbidden) {
		t.Fatalf("another Merchant created draft: %v", e)
	}
	// HTTP and SQL use the same owner command; replay never creates another record.
	draftHTTP, err := NewMerchantCatalogDraftHandler(registrar)
	if err != nil {
		t.Fatal(err)
	}
	post := func(input string) (int, MerchantCatalogDraftResult) {
		request := httptest.NewRequest("POST", "/v1/stores/catalog-a/catalog", strings.NewReader(input))
		request.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-Actor-ID", "merchant-b")
		response := httptest.NewRecorder()
		mux := http.NewServeMux()
		mux.Handle("POST /v1/stores/{storeID}/catalog", draftHTTP)
		mux.ServeHTTP(response, request)
		var result MerchantCatalogDraftResult
		if (response.Code == 200 || response.Code == 201) && json.Unmarshal(response.Body.Bytes(), &result) != nil {
			t.Fatal("draft HTTP invalid JSON")
		}
		return response.Code, result
	}
	encoded, _ := json.Marshal(command)
	if code, replay := post(string(encoded)); code != 200 || !replay.Replay || replay.Offer.ID != draftOfferID {
		t.Fatalf("HTTP replay mismatch code=%d body=%+v", code, replay)
	}
	if code, _ := post(`{"operationId":"create-draft-0001","OperationID":"changed","name":"X","priceYer":"999","stockUnits":0}`); code != 400 {
		t.Fatalf("duplicate command identity reached SQL: %d", code)
	}
	newHTTP := command
	newHTTP.OperationID = "create-draft-http-0002"
	const httpDraftName = "قهوة\uFEFF"
	newHTTP.Name = "\u0085" + httpDraftName + "\u2003"
	payloadHTTP, _ := json.Marshal(newHTTP)
	if code, created := post(string(payloadHTTP)); code != 201 || created.Replay ||
		created.Offer.StoreID != "catalog-a" || created.Offer.Name != httpDraftName ||
		created.Offer.Published || created.Offer.Available {
		t.Fatalf("HTTP did not create one unpublished DSH draft: code=%d result=%+v", code, created)
	}
	// DSH alone trims Unicode whitespace. FEFF is a literal searchable rune.
	if code, page := get(handler, "/v1/stores/catalog-a/catalog?q="+url.QueryEscape("\uFEFF")); code != 200 || len(page.Items) != 1 || page.Items[0].Name != httpDraftName {
		t.Fatalf("literal FEFF search: %d %+v", code, page)
	}
	if code, page := get(handler, "/v1/stores/catalog-a/catalog?q="+url.QueryEscape("\u0085\u2003")); code != 200 || len(page.Items) != 4 {
		t.Fatalf("owner whitespace-only search: %d %+v", code, page)
	}
	var records, offers, products, variants int
	for _, check := range []struct {
		sql  string
		dest *int
	}{
		{"SELECT count(*) FROM " + schema + ".catalog_draft_commands WHERE actor_id='merchant-a'", &records},
		{"SELECT count(*) FROM " + schema + ".offers WHERE store_id='catalog-a'", &offers},
		{"SELECT count(*) FROM " + schema + ".products WHERE store_id='catalog-a'", &products},
		{"SELECT count(*) FROM " + schema + ".variants v JOIN " + schema + ".products p ON p.id=v.product_id WHERE p.store_id='catalog-a'", &variants},
	} {
		if e := independent.QueryRowContext(ctx, check.sql).Scan(check.dest); e != nil {
			t.Fatal(e)
		}
	}
	if records != 2 || offers != 4 || products != 4 || variants != 4 {
		t.Fatalf("duplicate or missing durable DSH draft records commands=%d offers=%d products=%d variants=%d", records, offers, products, variants)
	}
	// Immutable command history must not allow rewriting an accepted operation key.
	if _, e := independent.ExecContext(ctx, "UPDATE "+schema+".catalog_draft_commands SET request_hash=repeat('0',64) WHERE actor_id='merchant-a'"); e == nil {
		t.Fatal("DSH command audit can be rewritten")
	}

	firstEdit := MerchantCatalogDraftEditChange{
		OperationID: "edit-draft-0001", ExpectedVersion: 1, Name: "مسودة معدلة", PriceYER: "2500", StockUnits: 8,
	}
	secondEdit := MerchantCatalogDraftEditChange{
		OperationID: "edit-draft-0002", ExpectedVersion: 1, Name: "مسودة متنافسة", PriceYER: "2700", StockUnits: 5,
	}
	type editOutcome struct {
		result MerchantCatalogDraftEditResult
		err    error
	}
	edits := make(chan editOutcome, 2)
	for _, input := range []MerchantCatalogDraftEditChange{firstEdit, secondEdit} {
		group.Add(1)
		go func(input MerchantCatalogDraftEditChange) {
			defer group.Done()
			value, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", draftOfferID, input)
			edits <- editOutcome{result: value, err: e}
		}(input)
	}
	group.Wait()
	close(edits)
	var winning MerchantCatalogDraftEditChange
	success, conflicts := 0, 0
	for outcome := range edits {
		switch {
		case outcome.err == nil:
			success++
			if outcome.result.Offer.DraftVersion != 2 || outcome.result.Replay || outcome.result.Offer.Published || !outcome.result.Offer.DraftEditable {
				t.Fatalf("first draft edit not one safe increment: %+v", outcome.result)
			}
			if outcome.result.Offer.Name == firstEdit.Name {
				winning = firstEdit
			} else {
				winning = secondEdit
			}
		case errors.Is(outcome.err, ErrCatalogDraftVersionConflict):
			conflicts++
		default:
			t.Fatalf("unexpected concurrent edit result: %v", outcome.err)
		}
	}
	if success != 1 || conflicts != 1 {
		t.Fatalf("lost-update protection failed: successes=%d conflicts=%d", success, conflicts)
	}
	if _, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-b", draftOfferID, winning); !errors.Is(e, identityaccess.ErrForbidden) {
		t.Fatalf("cross-Store draft edit accepted: %v", e)
	}
	if _, e := otherRegistrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(otherRegistrar.identity, "synthetic"), "catalog-a", draftOfferID, winning); !errors.Is(e, identityaccess.ErrForbidden) {
		t.Fatalf("cross-actor draft edit accepted: %v", e)
	}
	publishedAttempt := winning
	publishedAttempt.OperationID = "edit-draft-published-0004"
	if _, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", "of-b", publishedAttempt); !errors.Is(e, identityaccess.ErrForbidden) {
		t.Fatalf("published offer editable as draft: %v", e)
	}
	foreignDraftAttempt := winning
	foreignDraftAttempt.OperationID = "edit-draft-unregistered-0005"
	if _, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", "of-a", foreignDraftAttempt); !errors.Is(e, identityaccess.ErrForbidden) {
		t.Fatalf("non-DSH-created draft editable: %v", e)
	}
	malformed := winning
	malformed.PriceYER = "9999"
	if _, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", draftOfferID, malformed); !errors.Is(e, storeaccess.ErrOperationConflict) {
		t.Fatalf("same edit operation mutated on retry: %v", e)
	}
	const nextName = "مرحلة ثالثة\uFEFF"
	next := MerchantCatalogDraftEditChange{
		OperationID: "edit-draft-0003", ExpectedVersion: 2, Name: "\u0085" + nextName + "\u2003", PriceYER: "3000", StockUnits: 2,
	}
	third, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", draftOfferID, next)
	if e != nil || third.Replay || third.Offer.DraftVersion != 3 || third.Offer.Name != nextName {
		t.Fatalf("second versioned edit not durable: %+v err=%v", third, e)
	}
	replay, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", draftOfferID, winning)
	if e != nil || !replay.Replay || replay.Offer.DraftVersion != 2 ||
		replay.Offer.Name != winning.Name || replay.Offer.PriceYER != winning.PriceYER {
		t.Fatalf("historical edit replay changed after later edit: %+v err=%v", replay, e)
	}
	original, e := registrar.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", command)
	if e != nil || !original.Replay || original.Offer.DraftVersion != 1 ||
		original.Offer.Name != "مسودة جديدة" || original.Offer.PriceYER != "2300" {
		t.Fatalf("original creation replay drifted after edit: %+v err=%v", original, e)
	}
	var durableName, durablePrice string
	var durableStock, durableVersion int64
	e = independent.QueryRowContext(ctx, `SELECT p.name,o.price_yer::text,o.stock_units,o.draft_version
	 FROM `+schema+`.offers o JOIN `+schema+`.products p ON p.id=o.product_id
	 WHERE o.id=$1`, draftOfferID).Scan(&durableName, &durablePrice, &durableStock, &durableVersion)
	if e != nil || durableName != nextName || durablePrice != next.PriceYER ||
		durableStock != next.StockUnits || durableVersion != 3 {
		t.Fatalf("independent DSH current edit readback failed: name=%s price=%s stock=%d version=%d err=%v", durableName, durablePrice, durableStock, durableVersion, e)
	}
	if e = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_draft_edit_commands WHERE actor_id='merchant-a'").Scan(&records); e != nil || records != 2 {
		t.Fatalf("edit replay wrote unexpected journal count=%d err=%v", records, e)
	}

	historyHandler, e := NewMerchantCatalogDraftHistoryHandler(&Catalog{identity: merchant, db: db, schema: schema})
	if e != nil {
		t.Fatal(e)
	}
	historyRoute := func(handler http.Handler, store, offer, selectors string) (int, MerchantCatalogDraftHistoryPage) {
		t.Helper()
		mux := http.NewServeMux()
		mux.Handle("GET /v1/stores/{storeID}/catalog/{offerID}/draft-history", handler)
		req := httptest.NewRequest("GET", "/v1/stores/"+store+"/catalog/"+offer+"/draft-history"+selectors, nil)
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		var page MerchantCatalogDraftHistoryPage
		if res.Code == 200 && json.Unmarshal(res.Body.Bytes(), &page) != nil {
			t.Fatal("invalid history response")
		}
		return res.Code, page
	}
	code, history := historyRoute(historyHandler, "catalog-a", draftOfferID, "?limit=1")
	if code != 200 || history.ActorID != "merchant-a" || history.StoreID != "catalog-a" ||
		history.OfferID != draftOfferID || history.NextBeforeVersion != "3" || len(history.Entries) != 1 {
		t.Fatalf("draft history first page: %d %+v", code, history)
	}
	entry := history.Entries[0]
	if entry.Version != 3 || entry.PreviousPriceYER != winning.PriceYER || entry.PriceYER != next.PriceYER ||
		entry.PreviousStockUnits != winning.StockUnits || entry.StockUnits != next.StockUnits || entry.CommittedAt.IsZero() {
		t.Fatalf("draft history must reflect immutable transition: %+v", entry)
	}
	code, history = historyRoute(historyHandler, "catalog-a", draftOfferID, "?limit=1&beforeVersion=3")
	if code != 200 || len(history.Entries) != 1 || history.NextBeforeVersion != "" ||
		history.Entries[0].Version != 2 || history.Entries[0].PreviousPriceYER != command.PriceYER ||
		history.Entries[0].PriceYER != winning.PriceYER {
		t.Fatalf("draft history second page: %d %+v", code, history)
	}
	code, history = historyRoute(historyHandler, "catalog-a", "of-b", "")
	if code != 200 || history.Entries == nil || len(history.Entries) != 0 {
		t.Fatalf("published offer must not fabricate draft history: %d %+v", code, history)
	}
	for _, scope := range [][2]string{{"catalog-b", draftOfferID}, {"catalog-a", "of-foreign"}, {"catalog-a", "missing"}} {
		code, _ = historyRoute(historyHandler, scope[0], scope[1], "")
		if code != 403 {
			t.Fatalf("history scope %v returned %d", scope, code)
		}
	}
	revokedHistory, _ := NewMerchantCatalogDraftHistoryHandler(&Catalog{identity: &testfixture.ChangingMerchantIdentity{}, db: db, schema: schema})
	if code, _ = historyRoute(revokedHistory, "catalog-a", draftOfferID, ""); code != 401 {
		t.Fatalf("revoked history returned %d", code)
	}
	if _, e := readMerchantCatalogDraftHistory(ctx, shadow, schema+"_missing", "merchant-a", "catalog-a", draftOfferID, 20, 0); !errors.Is(e, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("missing owner history scope admitted: %v", e)
	}
	// Verify both historical transitions independently, including the old values
	// from the locked version rather than a later read of the current Offer.
	for _, entry := range []struct {
		before    MerchantCatalogDraftChange
		after     MerchantCatalogDraftEditChange
		afterName string
	}{
		{command, winning, winning.Name},
		{MerchantCatalogDraftChange{Name: winning.Name, PriceYER: winning.PriceYER, StockUnits: winning.StockUnits}, next, nextName},
	} {
		var oldName, oldPrice, newName, newPrice, auditStore, auditOffer string
		var oldStock, newStock, expectedVersion, resultVersion int64
		e = independent.QueryRowContext(ctx, `SELECT store_id,offer_id,expected_version,result_version,
			old_name,old_price_yer::text,old_stock_units,result_name,result_price_yer::text,result_stock_units
			FROM `+schema+`.catalog_draft_edit_commands WHERE actor_id=$1 AND operation_id=$2`,
			"merchant-a", entry.after.OperationID).Scan(&auditStore, &auditOffer, &expectedVersion, &resultVersion,
			&oldName, &oldPrice, &oldStock, &newName, &newPrice, &newStock)
		if e != nil || auditStore != "catalog-a" || auditOffer != draftOfferID ||
			expectedVersion != entry.after.ExpectedVersion || resultVersion != expectedVersion+1 ||
			oldName != strings.TrimSpace(entry.before.Name) || oldPrice != entry.before.PriceYER ||
			oldStock != entry.before.StockUnits || newName != entry.afterName ||
			newPrice != entry.after.PriceYER || newStock != entry.after.StockUnits {
			t.Fatalf("durable audit transition mismatch for %s: %v", entry.after.OperationID, e)
		}
	}
	for _, entry := range []struct {
		store, operation, state string
		expected                int64
	}{
		{"catalog-b", "audit-cross-store-0001", "23503", 10},
		{"catalog-a", "audit-duplicate-version-0001", "23505", 1},
	} {
		_, e = independent.ExecContext(ctx, `INSERT INTO `+schema+`.catalog_draft_edit_commands
			(actor_id,operation_id,request_hash,store_id,offer_id,expected_version,result_version,
			old_name,old_price_yer,old_stock_units,result_name,result_price_yer,result_stock_units)
			VALUES ('merchant-a',$1,repeat('a',64),$2,$3,$4,$5,'old',1,0,'new',2,1)`,
			entry.operation, entry.store, draftOfferID, entry.expected, entry.expected+1)
		var pgErr interface{ SQLState() string }
		if !errors.As(e, &pgErr) || pgErr.SQLState() != entry.state {
			t.Fatalf("audit integrity: expected %s for %s, got %v", entry.state, entry.operation, e)
		}
	}
	if _, e = independent.ExecContext(ctx, "DELETE FROM "+schema+".catalog_draft_edit_commands WHERE actor_id='merchant-a'"); e == nil {
		t.Fatal("draft edit journal can be deleted")
	}
	if _, e = independent.ExecContext(ctx, "UPDATE "+schema+".catalog_draft_edit_commands SET result_price_yer=1 WHERE actor_id='merchant-a'"); e == nil {
		t.Fatal("draft edit journal can be rewritten")
	}
	editHandler, e := NewMerchantCatalogEditHandler(registrar)
	if e != nil {
		t.Fatal(e)
	}
	patch := func(path, body string) (int, MerchantCatalogDraftEditResult) {
		req := httptest.NewRequest("PATCH", path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		req.Header.Set("Content-Type", "application/json")
		result := httptest.NewRecorder()
		router := http.NewServeMux()
		router.Handle("PATCH /v1/stores/{storeID}/catalog/{offerID}", editHandler)
		router.ServeHTTP(result, req)
		var value MerchantCatalogDraftEditResult
		if result.Code == 200 && json.Unmarshal(result.Body.Bytes(), &value) != nil {
			t.Fatalf("invalid edit JSON: %s", result.Body.String())
		}
		return result.Code, value
	}
	editBody, _ := json.Marshal(next)
	if status, retried := patch("/v1/stores/catalog-a/catalog/"+draftOfferID, string(editBody)); status != 200 || !retried.Replay || retried.Offer.DraftVersion != 3 || retried.Offer.Name != nextName {
		t.Fatalf("HTTP edit retry failed: status=%d result=%+v", status, retried)
	}
	if status, _ := patch("/v1/stores/catalog-a/catalog/"+draftOfferID,
		`{"operationId":"edit-draft-0003","ExpectedVersion":100,"expectedVersion":2,"name":"x","priceYer":"3","stockUnits":2}`); status != 400 {
		t.Fatalf("duplicate version JSON reached writer status=%d", status)
	}
	// Add more offers than the maximum catalog page size in the disposable schema.
	for _, statement := range []string{
		"INSERT INTO " + schema + ".products(id,store_id,name,active) SELECT 'summary-p-'||n,'catalog-a','Inventory fixture',true FROM generate_series(1,60) n",
		"INSERT INTO " + schema + ".variants(id,product_id,sellable,required_attributes_valid) SELECT 'summary-v-'||n,'summary-p-'||n,true,true FROM generate_series(1,60) n",
		"INSERT INTO " + schema + ".offers(id,store_id,product_id,variant_id,published,available,price_yer,stock_units) SELECT 'summary-of-'||n,'catalog-a','summary-p-'||n,'summary-v-'||n,true,true,100,n%2 FROM generate_series(1,60) n",
	} {
		if _, err := db.ExecContext(ctx, statement); err != nil {
			t.Fatal(err)
		}
	}
	status, summary = getSummary(merchant, summaryPath, "synthetic")
	if status != 200 || summary != (MerchantInventorySummary{ActorID: "merchant-a", StoreID: "catalog-a", TotalOffers: 64, PublishedOffers: 61, AvailableOffers: 31, UnavailableOffers: 30, StockoutOffers: 30}) {
		t.Fatalf("whole Store inventory must exceed page limit: %d %+v", status, summary)
	}
	for _, tc := range []struct {
		selector string
		want     int64
	}{
		{"published", summary.PublishedOffers}, {"unpublished", summary.TotalOffers - summary.PublishedOffers},
		{"available", summary.AvailableOffers}, {"unavailable", summary.UnavailableOffers}, {"stockout", summary.StockoutOffers},
	} {
		cursor := ""
		var count int64
		for pageIndex := 0; pageIndex < 10; pageIndex++ {
			path := "/v1/stores/catalog-a/catalog?limit=10&status=" + tc.selector
			if cursor != "" {
				path += "&cursor=" + cursor
			}
			code, page := get(handler, path)
			if code != 200 || len(page.Items) > 10 {
				t.Fatalf("filtered page %s: %d %+v", tc.selector, code, page)
			}
			for _, item := range page.Items {
				if item.ID <= cursor || item.StoreID != "catalog-a" {
					t.Fatalf("filtered cursor/scope mismatch: %+v", item)
				}
				cursor = item.ID
				count++
			}
			if page.NextCursor == "" {
				break
			}
			if page.NextCursor != cursor {
				t.Fatalf("filtered continuation mismatch: %+v", page)
			}
		}
		if count != tc.want {
			t.Fatalf("filtered count %s=%d, summary=%d", tc.selector, count, tc.want)
		}
	}
	t.Run("SharedProductOwnOffers", func(t *testing.T) {
		for _, statement := range []string{
			"INSERT INTO " + schema + ".verticals(id,active) VALUES('pharmacy',true)",
			"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name) VALUES ('catalog-c','merchant-c','sanaa','pharmacy','DIRECT','Different vertical'),('catalog-d','merchant-d','sanaa','grocery','DIRECT','Reference probe')",
			"INSERT INTO " + schema + ".products(id,shared_vertical_id,name,active) VALUES('shared-p','grocery','دقيق مشترك',true)",
			"INSERT INTO " + schema + ".variants(id,product_id,sellable,required_attributes_valid) VALUES('shared-v','shared-p',true,true)",
			"INSERT INTO " + schema + ".offers(id,store_id,product_id,variant_id,product_scope,shared_vertical_id,published,available,price_yer,stock_units) VALUES ('shared-a','catalog-a','shared-p','shared-v','SHARED','grocery',true,true,275,9),('shared-b','catalog-b','shared-p','shared-v','SHARED','grocery',true,true,300,0)",
		} {
			if _, err := db.ExecContext(ctx, statement); err != nil {
				t.Fatal(err)
			}
		}
		// Probe each owner reference with an unused Store/Variant pair, so a
		// unique-identity rejection cannot conceal a broken foreign key.
		for _, denied := range []struct {
			caseName, store, product, variant, scope, constraint string
			vertical                                             any
		}{
			{"wrong vertical", "catalog-c", "shared-p", "shared-v", "SHARED", "offers_store_id_shared_vertical_id_fkey", "grocery"},
			{"wrong variant", "catalog-d", "shared-p", "v-a", "SHARED", "offers_variant_id_product_id_fkey", "grocery"},
			{"wrong private owner", "catalog-d", "p-a", "v-a", "STORE_SCOPED", "offers_product_id_product_scope_product_scope_id_fkey", nil},
			{"wrong product scope", "catalog-d", "shared-p", "shared-v", "STORE_SCOPED", "offers_product_id_product_scope_product_scope_id_fkey", nil},
		} {
			t.Run(denied.caseName, func(t *testing.T) {
				_, e := db.ExecContext(ctx, "INSERT INTO "+schema+".offers(id,store_id,product_id,variant_id,product_scope,shared_vertical_id,price_yer,stock_units) VALUES('invalid-shared',$1,$2,$3,$4,$5,1,0)",
					denied.store, denied.product, denied.variant, denied.scope, denied.vertical)
				var violation *pq.Error
				if !errors.As(e, &violation) || violation.Code != "23503" || violation.Constraint != denied.constraint {
					t.Fatalf("expected foreign key %s: %v", denied.constraint, e)
				}
			})
		}
		var invalidCount int
		if e := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".offers WHERE id='invalid-shared' OR store_id='catalog-d'").Scan(&invalidCount); e != nil || invalidCount != 0 {
			t.Fatalf("rejected offers persisted: %d %v", invalidCount, e)
		}
		for _, tc := range []struct {
			store, actor, offer, price string
			stock                      int64
		}{
			{"catalog-a", "merchant-a", "shared-a", "275", 9},
			{"catalog-b", "merchant-b", "shared-b", "300", 0},
		} {
			reader, e := NewMerchantCatalogHandler(&Catalog{identity: catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: tc.actor, Role: identityaccess.MerchantRole}}, db: db, schema: schema})
			if e != nil {
				t.Fatal(e)
			}
			code, result := get(reader, "/v1/stores/"+tc.store+"/catalog?q="+url.QueryEscape("دقيق مشترك"))
			if code != 200 || len(result.Items) != 1 {
				t.Fatalf("shared Offer readback for %s: %d %+v", tc.store, code, result)
			}
			row := result.Items[0]
			if row.ProductID != "shared-p" || row.VariantID != "shared-v" || row.ProductScope != "SHARED" || row.ID != tc.offer || row.StoreID != tc.store || row.PriceYER != tc.price || row.StockUnits != tc.stock {
				t.Fatalf("shared identity or independent price/stock changed: %+v", row)
			}
		}
		if code, _ := get(handler, "/v1/stores/catalog-b/catalog"); code != http.StatusForbidden {
			t.Fatalf("shared Product allowed foreign inventory read: %d", code)
		}
		if _, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", "shared-a", winning); !errors.Is(e, storeaccess.ErrOperationConflict) {
			t.Fatalf("conflicting prior key crossed Offer scope: %v", e)
		}
		attempt := winning
		attempt.OperationID = "shared-forbidden-rename"
		if _, e := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", "shared-a", attempt); !errors.Is(e, identityaccess.ErrForbidden) {
			t.Fatalf("Store draft editor could modify a shared Product: %v", e)
		}
		var name string
		if e := independent.QueryRowContext(ctx, "SELECT name FROM "+schema+".products WHERE id='shared-p'").Scan(&name); e != nil || name != "دقيق مشترك" {
			t.Fatalf("shared Product after denied edit: %q %v", name, e)
		}
	})
	t.Run("ExactActorOwnerDomain", func(t *testing.T) {
		// Keep the real canonical SQL constraints enabled. A malformed actor
		// must be rejected at both the persistence and owner-read boundaries.
		const originalOwner = "merchant-a"
		readOwner := func(t *testing.T) string {
			t.Helper()
			var stored string
			if err := db.QueryRowContext(ctx, "SELECT owner_actor_id FROM "+schema+".stores WHERE id='catalog-a'").Scan(&stored); err != nil {
				t.Fatal(err)
			}
			return stored
		}
		if stored := readOwner(t); stored != originalOwner {
			t.Fatalf("unexpected initial fixture owner: %q", stored)
		}
		for _, tc := range []struct {
			name, subject string
			want          int
		}{
			{"ascii-128", strings.Repeat("a", 128), http.StatusOK},
			{"arabic-128", strings.Repeat("\u0634", 64), http.StatusOK},
			{"astral-128", strings.Repeat("\U0001f600", 32), http.StatusOK},
			{"bom-opaque", "\ufeffmerchant", http.StatusOK},
			{"ascii-129", strings.Repeat("a", 129), http.StatusUnauthorized},
			{"arabic-130", strings.Repeat("\u0634", 65), http.StatusUnauthorized},
			{"astral-132", strings.Repeat("\U0001f600", 33), http.StatusUnauthorized},
			{"empty", "", http.StatusUnauthorized},
			{"control-c0", "merchant\u0001", http.StatusUnauthorized},
			{"control-c1", "merchant\u0085actor", http.StatusUnauthorized},
			{"leading-space", "\u00a0merchant", http.StatusUnauthorized},
			{"trailing-space", "merchant\u3000", http.StatusUnauthorized},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Cleanup(func() {
					// Restore even after a fatal assertion, so later tests retain their
					// own independent owner/terminal-version evidence.
					if _, err := db.ExecContext(ctx, "UPDATE "+schema+".stores SET owner_actor_id=$1 WHERE id='catalog-a'", originalOwner); err != nil {
						t.Errorf("restore synthetic owner: %v", err)
					}
				})
				_, writeErr := db.ExecContext(ctx, "UPDATE "+schema+".stores SET owner_actor_id=$1 WHERE id='catalog-a'", tc.subject)
				if tc.want == http.StatusOK {
					if writeErr != nil {
						t.Fatal(writeErr)
					}
					if got := readOwner(t); got != tc.subject {
						t.Errorf("SQL normalized admitted actor: %q", got)
					}
				} else {
					var violation *pq.Error
					if !errors.As(writeErr, &violation) || violation.Code != "23514" || violation.Constraint != "stores_owner_actor_id_check" {
						t.Fatalf("canonical SQL failed to deny actor at owner constraint: %v", writeErr)
					}
					if got := readOwner(t); got != originalOwner {
						t.Fatalf("rejected actor changed durable owner: %q", got)
					}
				}
				identity := catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: tc.subject, Role: identityaccess.MerchantRole}}
				catalogHandler, err := NewMerchantCatalogHandler(&Catalog{identity: identity, db: db, schema: schema})
				if err != nil {
					t.Fatal(err)
				}
				historyHandler, err := NewMerchantCatalogDraftHistoryHandler(&Catalog{identity: identity, db: db, schema: schema})
				if err != nil {
					t.Fatal(err)
				}
				catalogStatus, catalog := get(catalogHandler, "/v1/stores/catalog-a/catalog")
				inventoryStatus, inventory := getSummary(identity, summaryPath, "synthetic")
				historyStatus, history := historyRoute(historyHandler, "catalog-a", draftOfferID, "")
				if catalogStatus != tc.want || inventoryStatus != tc.want || historyStatus != tc.want {
					t.Errorf("actor bytes=%d: catalog=%d inventory=%d history=%d want=%d", len(tc.subject), catalogStatus, inventoryStatus, historyStatus, tc.want)
				}
				if tc.want == http.StatusOK {
					if catalog.ActorID != tc.subject || inventory.ActorID != tc.subject || history.ActorID != tc.subject {
						t.Error("exact admitted owner identity was not preserved")
					}
				} else {
					if _, err := readMerchantCatalog(ctx, db, schema, tc.subject, "catalog-a", 20, "", "", ""); !errors.Is(err, identityaccess.ErrUnauthorized) {
						t.Errorf("direct catalog read accepted inadmissible actor: %v", err)
					}
					if _, err := readMerchantInventorySummary(ctx, db, schema, tc.subject, "catalog-a"); !errors.Is(err, identityaccess.ErrUnauthorized) {
						t.Errorf("direct inventory read accepted inadmissible actor: %v", err)
					}
					if _, err := readMerchantCatalogDraftHistory(ctx, db, schema, tc.subject, "catalog-a", draftOfferID, 20, 0); !errors.Is(err, identityaccess.ErrUnauthorized) {
						t.Errorf("direct history read accepted inadmissible actor: %v", err)
					}
				}
			})
		}
		if stored := readOwner(t); stored != originalOwner {
			t.Fatalf("fixture owner was not restored: %q", stored)
		}
	})

	t.Run("OperatorSharedRegistry", func(t *testing.T) {
		_, err := db.ExecContext(ctx, `WITH registered AS (
			INSERT INTO `+schema+`.products(id,shared_vertical_id,name,active)
			SELECT 'shared-p-'||lpad(n::text,2,'0'),'grocery','Shared '||n,n<>20 FROM generate_series(1,21) n
			UNION ALL SELECT 'pharmacy-shared','pharmacy','Other vertical',true
			RETURNING id
		) INSERT INTO `+schema+`.variants(id,product_id) SELECT id||'-variant',id FROM registered`)
		if err != nil {
			t.Fatal(err)
		}
		read := func(identity *categoryIdentity, path, body string, auth bool, want int) sharedCatalogProductPage {
			t.Helper()
			mux := http.NewServeMux()
			mux.Handle("GET /v1/operators/verticals/{verticalID}/shared-products", NewOperatorSharedCatalogHandler(catalogForIdentity(registrar, identity)))
			w := categoryRequest(mux, "GET", path, body, auth)
			if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("registry %s: got %d, want %d: %s", path, w.Code, want, w.Body.String())
			}
			var page sharedCatalogProductPage
			if w.Code == 200 && json.Unmarshal(w.Body.Bytes(), &page) != nil {
				t.Fatal("invalid shared catalog page")
			}
			return page
		}
		operator := &categoryIdentity{role: identityaccess.OperatorRole, grant: true}
		firstPage := read(operator, "grocery/shared-products", "", true, 200)
		if firstPage.ActorID != "operator-category" || firstPage.VerticalID != "grocery" ||
			len(firstPage.Items) != 20 || firstPage.Items[0].ID != "shared-p" || firstPage.NextCursor != "shared-p-19" {
			t.Fatalf("shared registry first page: %+v", firstPage)
		}
		tail := read(operator, "grocery/shared-products?after="+firstPage.NextCursor, "", true, 200)
		if len(tail.Items) != 2 || tail.Items[0].ID != "shared-p-20" || tail.Items[0].Active ||
			tail.Items[1].ID != "shared-p-21" || tail.NextCursor != "" {
			t.Fatalf("shared registry continuation: %+v", tail)
		}
		other := read(operator, "pharmacy/shared-products", "", true, 200)
		if len(other.Items) != 1 || other.Items[0].ID != "pharmacy-shared" {
			t.Fatalf("registry vertical escape: %+v", other)
		}
		read(operator, "missing/shared-products", "", true, 404)
		read(operator, "grocery/shared-products?after=x&after=y", "", true, 400)
		read(operator, "grocery/shared-products", "body", true, 400)
		read(operator, "grocery/shared-products", "", false, 401)
		read(&categoryIdentity{role: identityaccess.MerchantRole, grant: true}, "grocery/shared-products", "", true, 403)
		read(&categoryIdentity{role: identityaccess.OperatorRole}, "grocery/shared-products", "", true, 403)
		read(&categoryIdentity{role: identityaccess.OperatorRole, grant: true, revokeAfter: 2}, "grocery/shared-products", "", true, 403)
	})
	t.Run("OperatorSharedDraftCreation", func(t *testing.T) {
		postRaw := func(identity *categoryIdentity, body string, want int) sharedCatalogDraftReceipt {
			t.Helper()
			mux := http.NewServeMux()
			mux.Handle("POST /v1/operators/verticals/{verticalID}/shared-products", NewOperatorSharedCatalogHandler(catalogForIdentity(registrar, identity)))
			w := categoryRequest(mux, "POST", "grocery/shared-products", body, true)
			if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("shared draft: got %d, want %d: %s", w.Code, want, w.Body.String())
			}
			var result sharedCatalogDraftReceipt
			if want == 200 && json.Unmarshal(w.Body.Bytes(), &result) != nil {
				t.Fatal("invalid shared draft receipt")
			}
			return result
		}
		post := func(identity *categoryIdentity, change sharedCatalogDraftChange, want int) sharedCatalogDraftReceipt {
			t.Helper()
			body, err := json.Marshal(change)
			if err != nil {
				t.Fatal(err)
			}
			return postRaw(identity, string(body), want)
		}
		operator := &categoryIdentity{role: identityaccess.OperatorRole, grant: true}
		change := sharedCatalogDraftChange{OperationID: "shared-draft-001", Name: "منتج مركزي جديد", Reason: "مراجعة الكتالوج"}
		post(&categoryIdentity{role: identityaccess.MerchantRole, grant: true}, change, 403)
		post(&categoryIdentity{role: identityaccess.OperatorRole}, change, 403)
		post(&categoryIdentity{role: identityaccess.OperatorRole, grant: true, revokeAfter: 2}, change, 403)
		created := post(operator, change, 200)
		if created.ActorID != "operator-category" || created.VerticalID != "grocery" || created.OperationID != change.OperationID ||
			created.Name != change.Name || created.ProductID == "" || created.VariantID == "" || created.Replay {
			t.Fatalf("invalid initial shared draft: %+v", created)
		}
		conflict := change
		conflict.Name = "اسم جديد لنفس المفتاح"
		post(operator, conflict, 409)
		unknown := sharedCatalogDraftChange{OperationID: "shared-draft-lost-ack", Name: "مسودة بإقرار مفقود", Reason: "إثبات إعادة القراءة"}
		post(&categoryIdentity{role: identityaccess.OperatorRole, grant: true, revokeAfter: 3}, unknown, 503)
		const astral = `\ud83c\udf6f`
		large := `{"operationId":"shared-draft-escaped","name":"` + strings.Repeat(astral, 160) + `","reason":"` + strings.Repeat(astral, 500) + `"}`
		if got := postRaw(operator, large, 200); got.Name != strings.Repeat("🍯", 160) {
			t.Fatal("valid escaped maximum did not preserve the name")
		}
		postRaw(operator, `{"operationId":"shared-draft-invalid","name":"x","reason":"y","active":true}`, 400)
		if _, err := db.ExecContext(ctx, "UPDATE "+schema+".verticals SET active=false WHERE id='grocery'"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if _, err := db.ExecContext(ctx, "UPDATE "+schema+".verticals SET active=true WHERE id='grocery'"); err != nil {
				t.Error(err)
			}
		})
		newDraft := change
		newDraft.OperationID = "shared-draft-002"
		post(operator, newDraft, 409)
		replay := post(operator, change, 200)
		created.Replay = true
		if replay != created {
			t.Fatalf("shared draft replay changed identity: %+v vs %+v", replay, created)
		}
		recovered := post(operator, unknown, 200)
		if !recovered.Replay || recovered.ProductID == "" || recovered.ProductID == created.ProductID || recovered.VariantID == "" {
			t.Fatalf("unconfirmed shared draft was not recovered by its original operation: %+v", recovered)
		}
		var durable bool
		err := independent.QueryRowContext(ctx, `SELECT count(*)=1 AND bool_and(p.store_id IS NULL AND p.scope='SHARED' AND NOT p.active
			AND p.shared_vertical_id='grocery' AND NOT v.sellable AND NOT v.required_attributes_valid AND NOT EXISTS (
				SELECT 1 FROM `+schema+`.offers o WHERE o.product_id=p.id)
			AND c.reason=$4 AND c.name=$5)
			FROM `+schema+`.catalog_shared_product_commands c
			JOIN `+schema+`.products p ON p.id=c.product_id JOIN `+schema+`.variants v ON v.id=c.variant_id AND v.product_id=p.id
			WHERE c.actor_id='operator-category' AND c.operation_id=$1 AND p.id=$2 AND v.id=$3`,
			change.OperationID, created.ProductID, created.VariantID, change.Reason, change.Name).Scan(&durable)
		if err != nil || !durable {
			t.Fatalf("shared draft persistence: %t %v", durable, err)
		}
		if _, err = independent.ExecContext(ctx, "UPDATE "+schema+".catalog_shared_product_commands SET reason='replacement' WHERE actor_id=$1 AND operation_id=$2", created.ActorID, change.OperationID); err == nil {
			t.Fatal("shared draft command evidence is mutable")
		}
	})

	// Exercise the terminal safe JSON revision through the canonical owner edit
	// and replay paths in the disposable PostgreSQL fixture.
	if _, err := db.ExecContext(ctx, "UPDATE "+schema+".offers SET draft_version=$1 WHERE id=$2", jsonwire.MaxExactInteger-1, draftOfferID); err != nil {
		t.Fatal(err)
	}
	terminalChange := MerchantCatalogDraftEditChange{
		OperationID: "catalog-max-version-0001", ExpectedVersion: jsonwire.MaxExactInteger - 1,
		Name: "مسودة نهائية", PriceYER: "3500", StockUnits: maxCatalogStockUnits,
	}
	terminal, err := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", draftOfferID, terminalChange)
	if err != nil || terminal.Replay || terminal.Offer.DraftEditable || terminal.Offer.DraftVersion != jsonwire.MaxExactInteger || terminal.Offer.StockUnits != maxCatalogStockUnits {
		t.Fatalf("terminal exact owner edit failed: %+v err=%v", terminal, err)
	}
	replayedTerminal, err := registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", draftOfferID, terminalChange)
	if err != nil || !replayedTerminal.Replay || replayedTerminal.Offer.DraftVersion != jsonwire.MaxExactInteger ||
		replayedTerminal.Offer.StockUnits != maxCatalogStockUnits || replayedTerminal.Offer.DraftEditable {
		t.Fatalf("terminal exact owner replay failed: %+v err=%v", replayedTerminal, err)
	}
	if _, err = registrar.editCatalogDraft(ctx, storeaccess.NativeMerchantActor(registrar.identity, "synthetic"), "catalog-a", draftOfferID, MerchantCatalogDraftEditChange{
		OperationID: "catalog-overflow-version-1", ExpectedVersion: jsonwire.MaxExactInteger,
		Name: "غير مسموح", PriceYER: "3600", StockUnits: 0,
	}); !errors.Is(err, ErrInvalidCatalogChange) {
		t.Fatalf("edit without a safe successor admitted: %v", err)
	}
	terminalPage, err := readMerchantCatalog(ctx, db, schema, "merchant-a", "catalog-a", 20, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	foundTerminal := false
	for _, offer := range terminalPage.Items {
		if offer.ID == draftOfferID {
			foundTerminal = offer.DraftVersion == jsonwire.MaxExactInteger && offer.StockUnits == maxCatalogStockUnits && !offer.DraftEditable
		}
	}
	if !foundTerminal {
		t.Fatal("private page did not preserve exact terminal revision and PostgreSQL integer stock")
	}
	terminalHistory, err := readMerchantCatalogDraftHistory(ctx, db, schema, "merchant-a", "catalog-a", draftOfferID, 1, 0)
	if err != nil || len(terminalHistory.Entries) != 1 || terminalHistory.Entries[0].Version != jsonwire.MaxExactInteger ||
		terminalHistory.NextBeforeVersion != strconv.FormatInt(jsonwire.MaxExactInteger, 10) {
		t.Fatalf("terminal exact history readback failed: %+v err=%v", terminalHistory, err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".offers SET draft_version=$1 WHERE id=$2", jsonwire.MaxExactInteger+1, draftOfferID); err == nil {
		t.Fatal("fresh DSH baseline admitted an unsafe JSON offer version")
	} else if !strings.Contains(err.Error(), "check constraint") {
		t.Fatalf("unsafe offer version was rejected for an unexpected reason: %v", err)
	}
	if _, err = db.ExecContext(ctx, `INSERT INTO `+schema+`.catalog_draft_edit_commands
		(actor_id,operation_id,request_hash,store_id,offer_id,expected_version,result_version,
		old_name,old_price_yer,old_stock_units,result_name,result_price_yer,result_stock_units)
		VALUES ('merchant-a','catalog-invalid-version-1',repeat('a',64),'catalog-a',$1,$2,$3,
		'مسودة نهائية',3500,2147483647,'غير مسموح',3600,0)`, draftOfferID, jsonwire.MaxExactInteger, jsonwire.MaxExactInteger+1); err == nil {
		t.Fatal("fresh DSH baseline admitted an unsafe expected/result version pair")
	} else if !strings.Contains(err.Error(), "check constraint") {
		t.Fatalf("unsafe expected/result version was rejected for an unexpected reason: %v", err)
	}
}

func TestMerchantInventorySummaryRejectsUnauthorizedBeforeDatabase(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	merchant := catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}
	const path = "/v1/stores/store-a/inventory-summary"
	for _, tc := range []struct {
		path, bearer string
		identity     identityaccess.Sessions
		status       int
	}{
		{path, "", merchant, 401},
		{path, "synthetic", catalogTestIdentity{denied: true}, 401},
		{path, "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 403},
		{path + "?limit=1", "synthetic", merchant, 400},
		{"/v1/stores/INVALID/inventory-summary", "synthetic", merchant, 400},
	} {
		h, err := NewMerchantInventorySummaryHandler(&Catalog{identity: tc.identity, db: db, schema: "dsh_test_inventory"})
		if err != nil {
			t.Fatal(err)
		}
		mux := http.NewServeMux()
		mux.Handle("GET /v1/stores/{storeID}/inventory-summary", h)
		req := httptest.NewRequest("GET", tc.path, nil)
		if tc.bearer != "" {
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.bearer))
		}
		reply := httptest.NewRecorder()
		mux.ServeHTTP(reply, req)
		if reply.Code != tc.status || reply.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("unexpected inventory response: %d expected %d", reply.Code, tc.status)
		}
	}
}

func TestMerchantDraftHistoryRejectsInvalidScope(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	merchant := catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}
	const route = "/v1/stores/store-a/catalog/of-a/draft-history"
	for _, tc := range []struct {
		path, bearer string
		identity     identityaccess.Sessions
		status       int
	}{
		{route, "", merchant, 401},
		{route, "synthetic", catalogTestIdentity{denied: true}, 401},
		{route, "synthetic", catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, 403},
		{route + "?limit=0", "synthetic", merchant, 400},
		{route + "?beforeVersion=2&beforeVersion=3", "synthetic", merchant, 400},
		{route + "?q=secret", "synthetic", merchant, 400},
		{route + "?beforeVersion=9007199254740992", "synthetic", merchant, 400},
		{"/v1/stores/store-a/catalog/INVALID/draft-history", "synthetic", merchant, 400},
	} {
		h, err := NewMerchantCatalogDraftHistoryHandler(&Catalog{identity: tc.identity, db: db, schema: "dsh_test_history"})
		if err != nil {
			t.Fatal(err)
		}
		mux := http.NewServeMux()
		mux.Handle("GET /v1/stores/{storeID}/catalog/{offerID}/draft-history", h)
		req := httptest.NewRequest("GET", tc.path, nil)
		if tc.bearer != "" {
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.bearer))
		}
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		if res.Code != tc.status || res.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s: status %d expected %d", tc.path, res.Code, tc.status)
		}
	}
}

func TestCatalogEmptyRequestRepresentationAcrossOwners(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	owner, err := New(catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, db, "dsh_test_catalog_read")
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	for _, route := range []struct {
		pattern    string
		newHandler func(*Catalog) (http.Handler, error)
	}{
		{"GET /v1/stores/{storeID}/catalog", NewMerchantCatalogHandler},
		{"GET /v1/stores/{storeID}/inventory-summary", NewMerchantInventorySummaryHandler},
		{"GET /v1/stores/{storeID}/catalog/{offerID}/draft-history", NewMerchantCatalogDraftHistoryHandler},
		{"GET /v1/stores/{storeID}/catalog/shared-variants", NewMerchantSharedCatalogHandler},
		{"GET /v1/stores/{storeID}/catalog-imports/{runID}", NewMerchantCatalogImportHandler},
		{"PATCH /v1/stores/{storeID}/catalog-imports/{runID}", NewMerchantCatalogImportHandler},
	} {
		h, err := route.newHandler(owner)
		if err != nil {
			t.Fatal(err)
		}
		mux.Handle(route.pattern, h)
	}
	operator := catalogForIdentity(nil, &categoryIdentity{role: identityaccess.OperatorRole, grant: true})
	mux.Handle("GET /v1/operators/verticals", NewOperatorCatalogVerticalsHandler(operator))
	mux.Handle("GET /v1/operators/verticals/{verticalID}/categories", NewOperatorCatalogCategoriesHandler(operator))
	mux.Handle("GET /v1/operators/verticals/{verticalID}/shared-products", NewOperatorSharedCatalogHandler(operator))
	for _, route := range []struct{ method, path string }{
		{"GET", "/v1/stores/store-a/catalog"}, {"GET", "/v1/stores/store-a/inventory-summary"}, {"GET", "/v1/stores/store-a/catalog/offer-a/draft-history"},
		{"GET", "/v1/stores/store-a/catalog/shared-variants"}, {"GET", "/v1/stores/store-a/catalog-imports/import-0001"}, {"PATCH", "/v1/stores/store-a/catalog-imports/import-0001"},
		{"GET", "/v1/operators/verticals"}, {"GET", "/v1/operators/verticals/food/categories"}, {"GET", "/v1/operators/verticals/food/shared-products"},
	} {
		for name, alter := range testfixture.InvalidEmptyRepresentations() {
			t.Run(route.method+"/"+route.path+"/"+name, func(t *testing.T) {
				r := httptest.NewRequest(route.method, route.path, nil)
				r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
				alter(r)
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, r)
				if w.Code != 400 || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("representation admitted: %d %s", w.Code, w.Body)
				}
			})
		}
	}
}

func TestCatalogAuthoringTextAndCreationIdentity(t *testing.T) {
	for _, tc := range []struct {
		name      string
		canonical string
		valid     bool
	}{
		{"name", "name", true},
		{"\u0085name\u2003", "name", true},
		{"name\uFEFF", "name\uFEFF", true},
		{strings.Repeat("\U0001F600", 160), strings.Repeat("\U0001F600", 160), true},
		{strings.Repeat("\U0001F600", 161), "", false},
		{"\u0085", "", false},
		{"a\u0000b", "", false},
		{"a\u0081b", "", false},
		{string([]byte{0xff}), "", false},
	} {
		draft := MerchantCatalogDraftChange{OperationID: "catalog-text-001", Name: tc.name, PriceYER: "1", StockUnits: 0}
		got, _, err := validateMerchantCatalogDraft(draft)
		edit, _, editErr := validateMerchantCatalogEdit(MerchantCatalogDraftEditChange{OperationID: draft.OperationID, ExpectedVersion: 1, Name: tc.name, PriceYER: draft.PriceYER, StockUnits: draft.StockUnits})
		_, sharedErr := validateSharedOffer(MerchantSharedOfferChange{OperationID: draft.OperationID, VariantID: "variant-a", Name: tc.name, PriceYER: draft.PriceYER, StockUnits: draft.StockUnits})
		if (err == nil) != tc.valid || (editErr == nil) != tc.valid || (sharedErr == nil) != (tc.valid && tc.name == tc.canonical) {
			t.Fatalf("catalog text admission diverged for %q: draft=%v edit=%v shared=%v", tc.name, err, editErr, sharedErr)
		}
		if tc.valid && (got.Name != tc.canonical || edit.Name != tc.canonical || !catalogText(tc.canonical, 160)) {
			t.Fatalf("canonical catalog name changed: %q / %q", got.Name, edit.Name)
		}
	}
	seen := map[string]bool{}
	for range 64 {
		suffix, err := catalogCreationSuffix()
		if err != nil || len(suffix) != 32 || strings.IndexFunc(suffix, func(r rune) bool { return !strings.ContainsRune("0123456789abcdef", r) }) != -1 || seen[suffix] {
			t.Fatalf("invalid catalog creation identity: %v", err)
		}
		seen[suffix] = true
	}
}
