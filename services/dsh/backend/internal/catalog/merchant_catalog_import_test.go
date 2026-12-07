package catalog

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestCatalogImportManifestValidation(t *testing.T) {
	valid := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("a", 64), Rows: []MerchantCatalogImportRow{{Row: 2, Name: "a", PriceYER: "12", StockUnits: "2"}}}
	if err := validateCatalogImport("import-0001", valid); err != nil {
		t.Fatal(err)
	}
	for _, change := range []MerchantCatalogImportChange{
		{},
		{SourceSHA256: valid.SourceSHA256, Rows: []MerchantCatalogImportRow{{Row: 3}}},
		{SourceSHA256: valid.SourceSHA256, Rows: []MerchantCatalogImportRow{{Row: 2, OfferID: "of-a"}}},
		{SourceSHA256: valid.SourceSHA256, Rows: []MerchantCatalogImportRow{{Row: 2, ExpectedVersion: 1}}},
		{SourceSHA256: valid.SourceSHA256, Rows: []MerchantCatalogImportRow{{Row: 2, SourceIssue: "UNKNOWN"}}},
		{SourceSHA256: valid.SourceSHA256, Rows: []MerchantCatalogImportRow{{Row: 2, SourceIssue: "INVALID_ROW", OfferID: "of-a", ExpectedVersion: 1}}},
		{SourceSHA256: valid.SourceSHA256, Rows: []MerchantCatalogImportRow{{Row: 2, Name: "New", PriceYER: "12", StockUnits: "2", CreateDraft: true, OfferID: "of-a", ExpectedVersion: 1}}},
		{SourceSHA256: valid.SourceSHA256, Rows: []MerchantCatalogImportRow{{Row: 2, Name: "New", PriceYER: "12", StockUnits: "2", CreateDraft: true, ExpectedVersion: 1}}},
		{SourceSHA256: valid.SourceSHA256, Rows: []MerchantCatalogImportRow{{Row: 2, Name: "New", PriceYER: "12", StockUnits: "2", CreateDraft: true, SourceIssue: "INVALID_ROW"}}},
	} {
		if validateCatalogImport("import-0001", change) == nil {
			t.Fatalf("invalid accepted: %+v", change)
		}
	}
	if catalogImportRowOperation("a", "b", "c", 2) == catalogImportRowOperation("a", "b", "c", 3) {
		t.Fatal("row operation collision")
	}
	if catalogImportRowOperation("a", "b", "c", 2) == catalogImportRowOperation("a", "b", "d", 2) {
		t.Fatal("run operation collision")
	}
	if catalogImportCreateRowOperation("a", "b", "c", 2) == catalogImportRowOperation("a", "b", "c", 2) {
		t.Fatal("creation and edit operation namespaces overlap")
	}
}

func TestCatalogImportCreateDraftAdmission(t *testing.T) {
	row := MerchantCatalogImportRow{Row: 2, Name: "New", PriceYER: "50", StockUnits: "0", CreateDraft: true}
	decision := classifyCatalogImportRow("merchant-a", "store-a", "import-0001", row, false)
	if decision.heldReason != "" || decision.input.OperationID != catalogImportCreateRowOperation("merchant-a", "store-a", "import-0001", 2) {
		t.Fatalf("explicit create was not admitted: %+v", decision)
	}
	created := MerchantCatalogImportOutcome{Row: 2, Status: "ACCEPTED", Reason: importCreated, OfferID: "of-new", ResultVersion: 1}
	result := MerchantCatalogImportResult{Total: 1, Outcomes: []MerchantCatalogImportOutcome{created}}
	if err := result.projectPage(0, result.prepareRows([]MerchantCatalogImportRow{row}, nil)); err != nil || result.Accepted != 1 {
		t.Fatalf("valid creation receipt rejected: %+v %v", result, err)
	}
	for _, outcome := range []MerchantCatalogImportOutcome{
		{Row: 2, Status: "ACCEPTED", Reason: importUpdated, OfferID: "of-new", ResultVersion: 2},
		{Row: 2, Status: "ACCEPTED", Reason: importCreated, OfferID: "of-new", ResultVersion: 2},
		{Row: 2, Status: "HELD", Reason: importUnselected},
	} {
		bad := MerchantCatalogImportResult{Total: 1, Outcomes: []MerchantCatalogImportOutcome{outcome}}
		if err := bad.projectPage(0, bad.prepareRows([]MerchantCatalogImportRow{row}, nil)); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Errorf("impossible create outcome admitted: %+v: %v", outcome, err)
		}
	}
}

func TestCatalogImportStoredManifestRejectsChangedContent(t *testing.T) {
	change := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("a", 64), Rows: []MerchantCatalogImportRow{{Row: 2, Name: "Milk", PriceYER: "100", StockUnits: "2"}}}
	manifest, digest, err := encodeCatalogImportManifest("import-0001", change)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decodeCatalogImportManifest("import-0001", digest, manifest); err != nil {
		t.Fatalf("unchanged manifest rejected: %v", err)
	}
	// PostgreSQL jsonb can reorder object keys and add whitespace.
	reordered := []byte(`{"rows":[{"stockUnits":"2","priceYer":"100","name":"Milk","row":2}],"sourceSha256":"` + change.SourceSHA256 + `"}`)
	if _, err := decodeCatalogImportManifest("import-0001", digest, reordered); err != nil {
		t.Fatalf("equivalent jsonb rejected: %v", err)
	}
	change.Rows[0].PriceYER = "101"
	changed, _, err := encodeCatalogImportManifest("import-0001", change)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := decodeCatalogImportManifest("import-0001", digest, changed); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("changed manifest not rejected: %v", err)
	}
	if _, err := decodeCatalogImportManifest("import-0001", strings.Repeat("0", 64), manifest); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("wrong digest not rejected: %v", err)
	}
}

func TestCatalogImportMalformedSourceRowIsHeldWithoutWriter(t *testing.T) {
	row := MerchantCatalogImportRow{Row: 2, Name: "Extra columns", PriceYER: "100", StockUnits: "2", SourceIssue: "INVALID_ROW"}
	change := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("a", 64), Rows: []MerchantCatalogImportRow{row}}
	if err := validateCatalogImport("import-0001", change); err != nil {
		t.Fatal(err)
	}
	service := &Catalog{}
	out, err := service.processCatalogImportRow(t.Context(), nil, "merchant-a", "store-a", classifyCatalogImportRow("merchant-a", "store-a", "import-0001", row, false))
	if err != nil || out.Status != "HELD" || out.Reason != "INVALID_VALUES" || out.OfferID != "" || out.ResultVersion != 0 {
		t.Fatalf("malformed source row must be held: %+v %v", out, err)
	}
}

func TestCatalogImportHandlerDeniesAnonymousAndMalformed(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	service := &Catalog{identity: catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, db: db, schema: "dsh_test_import"}
	h, err := NewMerchantCatalogImportHandler(service)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("/v1/stores/{storeID}/catalog-imports/{runID}", h)
	for _, tc := range []struct {
		method, path, token, body string
		status                    int
	}{
		{"GET", "/v1/stores/catalog-a/catalog-imports/import-0001", "", "", 401},
		{"PUT", "/v1/stores/catalog-a/catalog-imports/import-0001", "synthetic", `{"sourceSha256":"a","rows":[]}`, 400},
		{"PATCH", "/v1/stores/catalog-a/catalog-imports/import-0001", "synthetic", "{}", 400},
		{"GET", "/v1/stores/catalog-a/catalog-imports/import-0001?actor=merchant-b", "synthetic", "", 400},
		{"GET", "/v1/stores/catalog-a/catalog-imports/import-0001?offset=0&extra=%ZZ", "synthetic", "", 400},
		{"GET", "/v1/stores/catalog-a/catalog-imports/import-0001?offset=0&extra=1;bad=2", "synthetic", "", 400},
		{"DELETE", "/v1/stores/catalog-a/catalog-imports/import-0001", "synthetic", "", 405},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		if tc.method == "PUT" {
			req.Header.Set("Content-Type", "application/json")
		}
		if tc.token != "" {
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("unexpected %d %s", w.Code, w.Body.String())
		}
	}
}

func TestMerchantCatalogImportRealPostgresOwnerReadback(t *testing.T) {
	db, ctx, schema, dsn := testfixture.OrderabilityFixture(t, "import", 45*time.Second)
	for _, q := range []string{
		"INSERT INTO " + schema + ".service_cities(id,active) VALUES ('sanaa',true)",
		"INSERT INTO " + schema + ".verticals(id,active) VALUES ('grocery',true)",
		"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES ('import-a','merchant-a','sanaa','grocery','MARKETPLACE','Owned',false),('import-b','merchant-b','sanaa','grocery','DIRECT','Foreign',false)",
		"INSERT INTO " + schema + ".products(id,shared_vertical_id,name,active) VALUES ('shared-match','grocery','Shared match',true)",
	} {
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	service := &Catalog{identity: catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, db: db, schema: schema}
	other := &Catalog{identity: catalogTestIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}}, db: db, schema: schema}
	offer := func(name, id string) MerchantCatalogOffer {
		r, e := service.createCatalogDraft(ctx, storeaccess.NativeMerchantActor(service.identity, "synthetic"), "import-a", MerchantCatalogDraftChange{OperationID: id, Name: name, PriceYER: "100", StockUnits: 1})
		if e != nil {
			t.Fatal(e)
		}
		return r.Offer
	}
	a := offer("Milk", "draft-import-a")
	b := offer("Bread", "draft-import-b")
	c := offer("Stale", "draft-import-c")
	d := offer("Duplicate", "draft-import-d")
	f := offer("Published", "draft-import-f")
	g := offer("Owned match", "draft-import-g")
	if _, err := db.ExecContext(ctx, "UPDATE "+schema+".offers SET published=true WHERE id=$1", f.ID); err != nil {
		t.Fatal(err)
	}
	manifest := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("a", 64), Rows: []MerchantCatalogImportRow{
		{Row: 2, Name: a.Name, OfferID: a.ID, ExpectedVersion: 1, PriceYER: "123", StockUnits: "4"},
		{Row: 3, Name: c.Name, OfferID: c.ID, ExpectedVersion: 2, PriceYER: "456", StockUnits: "5"},
		{Row: 4, Name: d.Name, OfferID: d.ID, ExpectedVersion: 1, PriceYER: "321", StockUnits: "2"},
		{Row: 5, Name: "duplicate", PriceYER: "1", StockUnits: "1"},
		{Row: 6, Name: f.Name, OfferID: f.ID, ExpectedVersion: 1, PriceYER: "999", StockUnits: "1"},
		{Row: 7, Name: "Unknown", PriceYER: "50", StockUnits: "0", CreateDraft: true},
		{Row: 8, Name: " OWNED MATCH ", PriceYER: "60", StockUnits: "1", CreateDraft: true},
		{Row: 9, Name: "shared MATCH", PriceYER: "70", StockUnits: "1", CreateDraft: true},
	}}
	for i := 10; i < 29; i++ {
		manifest.Rows = append(manifest.Rows, MerchantCatalogImportRow{Row: i, Name: fmt.Sprintf("held-%d", i), SourceIssue: "INVALID_ROW"})
	}
	manifest.Rows = append(manifest.Rows, MerchantCatalogImportRow{Row: 29, Name: b.Name, OfferID: b.ID, ExpectedVersion: 1, PriceYER: "888", StockUnits: "6"})
	h, err := NewMerchantCatalogImportHandler(service)
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("/v1/stores/{storeID}/catalog-imports/{runID}", h)
	call := func(method string, body any) (int, MerchantCatalogImportResult) {
		t.Helper()
		var data string
		if body != nil {
			encoded, e := json.Marshal(body)
			if e != nil {
				t.Fatal(e)
			}
			data = string(encoded)
		}
		r := httptest.NewRequest(method, "/v1/stores/import-a/catalog-imports/import-0001", strings.NewReader(data))
		r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		if method == "PUT" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		var result MerchantCatalogImportResult
		if w.Code == 200 && json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatalf("invalid response %s", w.Body.String())
		}
		return w.Code, result
	}
	if code, r := call("PUT", manifest); code != 200 || r.Total != 28 || r.Processed != 0 || r.Accepted != 0 || r.Held != 0 || r.Failed != 0 || len(r.Outcomes) != 0 {
		t.Fatalf("start %d %+v", code, r)
	}
	changed := manifest
	changed.Rows = append([]MerchantCatalogImportRow(nil), manifest.Rows...)
	changed.Rows[0].PriceYER = "124"
	if code, _ := call("PUT", changed); code != 409 {
		t.Fatalf("mutated run %d", code)
	}
	if _, e := other.catalogImport(ctx, storeaccess.NativeMerchantActor(other.identity, "synthetic"), "import-a", "import-0001", nil, true, 0); !errors.Is(e, identityaccess.ErrForbidden) {
		t.Fatalf("foreign grant %v", e)
	}
	// Revocation after the actor was resolved must roll back both row
	// receipts and edits, not only suppress the HTTP acknowledgement.
	revoked := &Catalog{identity: &testfixture.ChangingMerchantIdentity{}, db: service.db, schema: service.schema}
	if _, e := revoked.catalogImport(ctx, storeaccess.NativeMerchantActor(revoked.identity, "synthetic"), "import-a", "import-0001", nil, true, 0); !errors.Is(e, storeaccess.ErrUnknownResult) {
		t.Fatalf("revoked transaction returned %v", e)
	}
	if code, r := call("GET", nil); code != 200 || r.Processed != 0 || len(r.Outcomes) != 0 {
		t.Fatalf("revoked transaction leaked durable effects %d %+v", code, r)
	}
	var versionAfterRevocation int64
	if e := db.QueryRowContext(ctx, "SELECT draft_version FROM "+schema+".offers WHERE id=$1", a.ID).Scan(&versionAfterRevocation); e != nil || versionAfterRevocation != 1 {
		t.Fatalf("revoked edit version=%d err=%v", versionAfterRevocation, e)
	}
	if code, r := call("PATCH", nil); code != 200 || r.Processed != 25 || r.Accepted != 2 || r.Held != 23 || r.Failed != 0 || len(r.Outcomes) != 25 {
		t.Fatalf("first chunk %d %+v", code, r)
	}
	if code, r := call("GET", nil); code != 200 || len(r.Outcomes) != 25 {
		t.Fatalf("durable read %d %+v", code, r)
	}
	code, result := call("PATCH", nil)
	if code != 200 || result.Processed != 28 || result.Accepted != 3 || result.Held != 25 || result.Failed != 0 || result.Offset != 25 || len(result.Outcomes) != 3 {
		t.Fatalf("second chunk %d %+v", code, result)
	}
	_, firstPage := call("GET", nil)
	if firstPage.Outcomes[0].Status != "ACCEPTED" || firstPage.Outcomes[0].ResultVersion != 2 || firstPage.Outcomes[1].Reason != "STALE_VERSION_OR_NAME" ||
		firstPage.Outcomes[2].Reason != "DUPLICATE" || firstPage.Outcomes[3].Reason != "DUPLICATE" || firstPage.Outcomes[4].Reason != "INELIGIBLE" ||
		firstPage.Outcomes[5].Status != "ACCEPTED" || firstPage.Outcomes[5].Reason != "CREATED" || firstPage.Outcomes[5].ResultVersion != 1 ||
		firstPage.Outcomes[6].Reason != "AMBIGUOUS_OR_CHANGED" || firstPage.Outcomes[6].OfferID != "" ||
		firstPage.Outcomes[7].Reason != "AMBIGUOUS_OR_CHANGED" || firstPage.Outcomes[7].OfferID != "" ||
		firstPage.Outcomes[8].Reason != "INVALID_VALUES" || result.Outcomes[2].Status != "ACCEPTED" {
		t.Fatalf("unexpected outcomes %+v", result.Outcomes)
	}
	if code, r := call("PATCH", nil); code != 200 || r.Processed != 28 || r.Accepted != 3 || r.Held != 25 || r.Failed != 0 || len(r.Outcomes) != 0 {
		t.Fatalf("completed retry %d %+v", code, r)
	}
	resolve := storeaccess.NativeMerchantActor(service.identity, "synthetic")
	raceRuns := []string{"import-race-a-0001", "import-race-b-0001"}
	raceManifest := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("f", 64), Rows: []MerchantCatalogImportRow{{
		Row: 2, Name: "Concurrent new", PriceYER: "75", StockUnits: "1", CreateDraft: true,
	}}}
	for _, run := range raceRuns {
		if _, err := service.catalogImport(ctx, resolve, "import-a", run, &raceManifest, false, 0); err != nil {
			t.Fatalf("start concurrent run %s: %v", run, err)
		}
	}
	type raceResult struct {
		run    string
		result MerchantCatalogImportResult
		err    error
	}
	started := make(chan struct{})
	completed := make(chan raceResult, len(raceRuns))
	var ready sync.WaitGroup
	for _, run := range raceRuns {
		ready.Add(1)
		go func(run string) {
			ready.Done()
			<-started
			result, err := service.catalogImport(ctx, resolve, "import-a", run, nil, true, 0)
			completed <- raceResult{run: run, result: result, err: err}
		}(run)
	}
	ready.Wait()
	close(started)
	acceptedRace, heldRace := 0, 0
	for range raceRuns {
		result := <-completed
		if result.err != nil || result.result.Processed != 1 || len(result.result.Outcomes) != 1 {
			t.Fatalf("concurrent run %s failed: %+v %v", result.run, result.result, result.err)
		}
		switch result.result.Outcomes[0].Reason {
		case importCreated:
			if result.result.Outcomes[0].ResultVersion != 1 {
				t.Fatalf("concurrent creation version: %+v", result.result.Outcomes[0])
			}
			acceptedRace++
		case importAmbiguousOrChanged:
			heldRace++
		default:
			t.Fatalf("unexpected concurrent creation outcome: %+v", result.result.Outcomes[0])
		}
	}
	if acceptedRace != 1 || heldRace != 1 {
		t.Fatalf("same-name concurrent imports must create once: accepted=%d held=%d", acceptedRace, heldRace)
	}
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	var accepted, edits, products, creations, createCommands int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_import_outcomes WHERE run_id='import-0001' AND status='ACCEPTED'").Scan(&accepted); err != nil || accepted != 3 {
		t.Fatalf("accepted=%d %v", accepted, err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_import_outcomes WHERE run_id='import-0001' AND reason='CREATED'").Scan(&creations); err != nil || creations != 1 {
		t.Fatalf("creations=%d %v", creations, err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_draft_edit_commands").Scan(&edits); err != nil || edits != 2 {
		t.Fatalf("edits=%d %v", edits, err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_draft_commands").Scan(&createCommands); err != nil || createCommands != 8 {
		t.Fatalf("creation commands=%d %v", createCommands, err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".products").Scan(&products); err != nil || products != 9 {
		t.Fatalf("products=%d %v", products, err)
	}
	var concurrentProducts int
	if err = independent.QueryRowContext(ctx, `SELECT count(*) FROM `+schema+`.products p JOIN `+schema+`.offers o ON o.product_id=p.id
		WHERE p.store_id='import-a' AND lower(normalize(btrim(p.name),NFC))='concurrent new'`).Scan(&concurrentProducts); err != nil || concurrentProducts != 1 {
		t.Fatalf("same-name imports created %d products: %v", concurrentProducts, err)
	}
	var existingNameStillOwned bool
	if err = independent.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM "+schema+".offers WHERE id=$1 AND store_id='import-a')", g.ID).Scan(&existingNameStillOwned); err != nil || !existingNameStillOwned {
		t.Fatalf("existing-name conflict fixture missing: %v %v", existingNameStillOwned, err)
	}
	var sharedNameStillOwned bool
	if err = independent.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM "+schema+".products WHERE id='shared-match' AND shared_vertical_id='grocery')").Scan(&sharedNameStillOwned); err != nil || !sharedNameStillOwned {
		t.Fatalf("shared-name conflict fixture missing: %v %v", sharedNameStillOwned, err)
	}
	var createdOffer string
	var productActive, variantSellable, requiredValid, published, available bool
	var createdPrice int64
	var createdStock int64
	if err = independent.QueryRowContext(ctx, `SELECT o.id,p.active,v.sellable,v.required_attributes_valid,o.published,o.available,o.price_yer,o.stock_units
		FROM `+schema+`.catalog_import_outcomes i JOIN `+schema+`.catalog_draft_commands c ON c.actor_id=i.actor_id AND c.operation_id=i.creation_operation_id AND c.store_id=i.store_id AND c.offer_id=i.created_offer_id
		JOIN `+schema+`.offers o ON o.id=c.offer_id JOIN `+schema+`.products p ON p.id=o.product_id JOIN `+schema+`.variants v ON v.id=o.variant_id
		WHERE i.actor_id='merchant-a' AND i.run_id='import-0001' AND i.reason='CREATED'`).
		Scan(&createdOffer, &productActive, &variantSellable, &requiredValid, &published, &available, &createdPrice, &createdStock); err != nil {
		t.Fatal(err)
	}
	if createdOffer == "" || productActive || variantSellable || requiredValid || published || available || createdPrice != 50 || createdStock != 0 {
		t.Fatalf("new draft escaped inactive/unpublished state: %q %t %t %t %t %t %d %d", createdOffer, productActive, variantSellable, requiredValid, published, available, createdPrice, createdStock)
	}
	_, err = independent.ExecContext(ctx, `INSERT INTO `+schema+`.catalog_import_outcomes
		(actor_id,run_id,store_id,row_number,status,reason,creation_operation_id,created_offer_id,created_result_version)
		VALUES('merchant-a','import-0001','import-a',30,'ACCEPTED','CREATED','missing-create-operation',$1,1)`, createdOffer)
	var createFKErr interface{ SQLState() string }
	if !errors.As(err, &createFKErr) || createFKErr.SQLState() != "23503" {
		t.Fatalf("creation receipt without its exact command was accepted: %v", err)
	}
	var price, version, stock int64
	if err = independent.QueryRowContext(ctx, "SELECT price_yer,draft_version,stock_units FROM "+schema+".offers WHERE id=$1", a.ID).Scan(&price, &version, &stock); err != nil || price != 123 || version != 2 || stock != 4 {
		t.Fatalf("durable offer: %d %d %d %v", price, version, stock, err)
	}
	// The database itself refuses receipts pointing at another Store or an
	// accepted edit without a version, independently of the HTTP checks.
	for _, tc := range []struct {
		store, status, reason, offer, state string
		row                                 int
		version                             any
	}{
		{"import-b", "HELD", "UNSELECTED", "", "23503", 30, nil},
		{"import-a", "ACCEPTED", "UPDATED", a.ID, "23514", 31, nil},
	} {
		_, err = independent.ExecContext(ctx, "INSERT INTO "+schema+`.catalog_import_outcomes
			(actor_id,run_id,store_id,row_number,status,reason,offer_id,result_version)
			VALUES ('merchant-a','import-0001',$1,$2,$3,$4,NULLIF($5,''),$6)`, tc.store, tc.row, tc.status, tc.reason, tc.offer, tc.version)
		var pgErr interface{ SQLState() string }
		if !errors.As(err, &pgErr) || pgErr.SQLState() != tc.state {
			t.Fatalf("receipt integrity: expected %s, got %v", tc.state, err)
		}
	}
	_, err = independent.ExecContext(ctx, "INSERT INTO "+schema+`.catalog_import_runs
		(actor_id,run_id,store_id,request_hash,manifest) VALUES ('merchant-a','invalid-run-0001','import-a',repeat('a',64),'{}')`)
	var pgErr interface{ SQLState() string }
	if !errors.As(err, &pgErr) || pgErr.SQLState() != "23514" {
		t.Fatalf("invalid manifest accepted: %v", err)
	}
	if _, err = independent.ExecContext(ctx, "DELETE FROM "+schema+".catalog_import_outcomes"); err == nil {
		t.Fatal("mutable receipt")
	}
	if _, err = independent.ExecContext(ctx, "UPDATE "+schema+".catalog_import_runs SET request_hash=repeat('b',64)"); err == nil {
		t.Fatal("mutable run")
	}
	t.Run("reject-cross-run-edit-receipt", func(t *testing.T) {
		// The foreign receipt has the same actor, Store, Offer, version and
		// values, but belongs to the earlier import's operation identity.
		const run = "import-reuse-0001"
		reused := MerchantCatalogImportChange{
			SourceSHA256: strings.Repeat("b", 64),
			Rows:         []MerchantCatalogImportRow{manifest.Rows[0]},
		}
		resolve := storeaccess.NativeMerchantActor(service.identity, "synthetic")
		if _, err := service.catalogImport(ctx, resolve, "import-a", run, &reused, false, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := independent.ExecContext(ctx, "INSERT INTO "+schema+".catalog_import_outcomes (actor_id,run_id,store_id,row_number,status,reason,offer_id,result_version) VALUES ('merchant-a',$1,'import-a',2,'ACCEPTED','UPDATED',$2,2)", run, a.ID); err != nil {
			t.Fatal(err)
		}
		for _, advance := range []bool{false, true} {
			if _, err := service.catalogImport(ctx, resolve, "import-a", run, nil, advance, 0); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
				t.Fatalf("accepted unrelated edit receipt, advance=%v err=%v", advance, err)
			}
		}
	})
	t.Run("reject-impossible-held-prefix-before-next-write", func(t *testing.T) {
		valid := MerchantCatalogImportRow{Row: 2, Name: "Unselected", PriceYER: "100", StockUnits: "0"}
		selected := manifest.Rows[0]
		invalid := selected
		invalid.PriceYER = "01"
		duplicate := valid
		duplicate.Name = "Repeated"
		invalidDuplicate := duplicate
		invalidDuplicate.StockUnits = "-1"
		for _, tc := range []struct {
			name      string
			row       MerchantCatalogImportRow
			duplicate bool
			reason    string
		}{
			{"false-invalid-unselected", valid, false, importInvalidValues},
			{"false-invalid-selected", selected, false, importInvalidValues},
			{"false-stale-invalid", invalid, false, importStaleVersionOrName},
			{"false-invalid-duplicate", duplicate, true, importInvalidValues},
			{"false-duplicate-invalid", invalidDuplicate, true, importDuplicate},
		} {
			t.Run(tc.name, func(t *testing.T) {
				run := "import-" + tc.name
				source := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("d", 64), Rows: []MerchantCatalogImportRow{tc.row}}
				for row := 3; row <= 26; row++ {
					source.Rows = append(source.Rows, MerchantCatalogImportRow{Row: row, Name: fmt.Sprintf("invalid-%d", row), SourceIssue: "INVALID_ROW"})
				}
				secondReason := importInvalidValues
				if tc.duplicate {
					source.Rows[1] = MerchantCatalogImportRow{Row: 3, Name: tc.row.Name, PriceYER: "1", StockUnits: "0"}
					secondReason = importDuplicate
				}
				source.Rows = append(source.Rows, MerchantCatalogImportRow{Row: 27, Name: b.Name, OfferID: b.ID, ExpectedVersion: 2, PriceYER: "777", StockUnits: "7"})
				resolve := storeaccess.NativeMerchantActor(service.identity, "synthetic")
				if _, err := service.catalogImport(ctx, resolve, "import-a", run, &source, false, 0); err != nil {
					t.Fatal(err)
				}
				if _, err := independent.ExecContext(ctx, "INSERT INTO "+schema+".catalog_import_outcomes(actor_id,run_id,store_id,row_number,status,reason) VALUES('merchant-a',$1,'import-a',2,'HELD',$2),('merchant-a',$1,'import-a',3,'HELD',$3)", run, tc.reason, secondReason); err != nil {
					t.Fatal(err)
				}
				if _, err := independent.ExecContext(ctx, "INSERT INTO "+schema+".catalog_import_outcomes(actor_id,run_id,store_id,row_number,status,reason) SELECT 'merchant-a',$1,'import-a',n,'HELD','INVALID_VALUES' FROM generate_series(4,26) n", run); err != nil {
					t.Fatal(err)
				}
				for _, advance := range []bool{false, true} {
					if _, err := service.catalogImport(ctx, resolve, "import-a", run, nil, advance, 0); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
						t.Fatalf("admitted impossible held prefix, advance=%v err=%v", advance, err)
					}
				}
				var version, count int
				if err := independent.QueryRowContext(ctx, "SELECT draft_version FROM "+schema+".offers WHERE id=$1", b.ID).Scan(&version); err != nil || version != 2 {
					t.Fatalf("invalid prefix changed next offer: %d %v", version, err)
				}
				if err := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_import_outcomes WHERE actor_id='merchant-a' AND run_id=$1", run).Scan(&count); err != nil || count != 25 {
					t.Fatalf("invalid prefix appended an outcome: %d %v", count, err)
				}
			})
		}
	})
	t.Run("reject-corrupt-prefix-before-next-write", func(t *testing.T) {
		const run = "import-prefix-0001"
		source := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("c", 64), Rows: []MerchantCatalogImportRow{manifest.Rows[0]}}
		for row := 3; row <= 26; row++ {
			source.Rows = append(source.Rows, MerchantCatalogImportRow{Row: row, SourceIssue: "INVALID_ROW"})
		}
		source.Rows = append(source.Rows, MerchantCatalogImportRow{Row: 27, Name: b.Name, OfferID: b.ID, ExpectedVersion: 2, PriceYER: "777", StockUnits: "7"})
		resolve := storeaccess.NativeMerchantActor(service.identity, "synthetic")
		if _, err := service.catalogImport(ctx, resolve, "import-a", run, &source, false, 0); err != nil {
			t.Fatal(err)
		}
		if _, err := independent.ExecContext(ctx, "INSERT INTO "+schema+".catalog_import_outcomes(actor_id,run_id,store_id,row_number,status,reason,offer_id,result_version) VALUES('merchant-a',$1,'import-a',2,'ACCEPTED','UPDATED',$2,2)", run, a.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := independent.ExecContext(ctx, "INSERT INTO "+schema+".catalog_import_outcomes(actor_id,run_id,store_id,row_number,status,reason) SELECT 'merchant-a',$1,'import-a',n,'HELD','INVALID_VALUES' FROM generate_series(3,26) n", run); err != nil {
			t.Fatal(err)
		}
		if _, err := service.catalogImport(ctx, resolve, "import-a", run, nil, true, 0); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Fatalf("advanced an unrelated durable prefix: %v", err)
		}
		var version, count int
		if err := independent.QueryRowContext(ctx, "SELECT draft_version FROM "+schema+".offers WHERE id=$1", b.ID).Scan(&version); err != nil || version != 2 {
			t.Fatalf("corrupt prefix changed the next Offer: version=%d err=%v", version, err)
		}
		if err := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_import_outcomes WHERE actor_id='merchant-a' AND run_id=$1", run).Scan(&count); err != nil || count != 25 {
			t.Fatalf("corrupt prefix appended an outcome: count=%d err=%v", count, err)
		}
	})
	t.Run("reject-mismatched-durable-edit-facts", func(t *testing.T) {
		for _, tc := range []struct {
			name, price         string
			stock               int64
			foreignName, rename bool
		}{
			{name: "price", price: "201", stock: 4},
			{name: "stock", price: "200", stock: 5},
			{name: "name", price: "200", stock: 4, foreignName: true},
			{name: "rename", price: "200", stock: 4, rename: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				target := offer("Receipt "+tc.name, "receipt-create-"+tc.name)
				run := "receipt-run-" + tc.name
				requestedName, actualName := target.Name, target.Name
				if tc.foreignName {
					requestedName += " other"
				}
				if tc.rename {
					requestedName += " changed"
					actualName = requestedName
				}
				source := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("d", 64), Rows: []MerchantCatalogImportRow{{Row: 2, Name: requestedName, PriceYER: "200", StockUnits: "4", OfferID: target.ID, ExpectedVersion: 1}}}
				resolve := storeaccess.NativeMerchantActor(service.identity, "synthetic")
				if _, err := service.catalogImport(ctx, resolve, "import-a", run, &source, false, 0); err != nil {
					t.Fatal(err)
				}
				tx, err := service.beginCatalogCommand(ctx, "merchant-a", "import-a")
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback()
				change := MerchantCatalogDraftEditChange{OperationID: catalogImportRowOperation("merchant-a", "import-a", run, 2), ExpectedVersion: 1, Name: actualName, PriceYER: tc.price, StockUnits: tc.stock}
				edited, err := service.editCatalogDraftTx(ctx, tx, "merchant-a", "import-a", target.ID, change, !tc.rename)
				if err != nil {
					t.Fatal(err)
				}
				if _, err = tx.ExecContext(ctx, "INSERT INTO catalog_import_outcomes(actor_id,run_id,store_id,row_number,status,reason,offer_id,result_version) VALUES('merchant-a',$1,'import-a',2,'ACCEPTED','UPDATED',$2,$3)", run, target.ID, edited.Offer.DraftVersion); err != nil {
					t.Fatal(err)
				}
				if err = service.commitCatalogCommand(ctx, tx, resolve, "merchant-a"); err != nil {
					t.Fatal(err)
				}
				for _, advance := range []bool{false, true} {
					if _, err = service.catalogImport(ctx, resolve, "import-a", run, nil, advance, 0); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
						t.Fatalf("accepted incorrect edit facts: advance=%v err=%v", advance, err)
					}
				}
			})
		}
	})
	t.Run("retain-canonical-normalized-and-historical-receipts", func(t *testing.T) {
		const run = "import-normalized-0001"
		source := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("e", 64), Rows: []MerchantCatalogImportRow{{Row: 2, Name: "  mILk  ", PriceYER: "124", StockUnits: "0005", OfferID: a.ID, ExpectedVersion: 2}}}
		resolve := storeaccess.NativeMerchantActor(service.identity, "synthetic")
		if _, err := service.catalogImport(ctx, resolve, "import-a", run, &source, false, 0); err != nil {
			t.Fatal(err)
		}
		result, err := service.catalogImport(ctx, resolve, "import-a", run, nil, true, 0)
		if err != nil || result.Accepted != 1 || len(result.Outcomes) != 1 || result.Outcomes[0].ResultVersion != 3 {
			t.Fatalf("valid normalized edit not admitted: %+v %v", result, err)
		}
		historical, err := service.catalogImport(ctx, resolve, "import-a", "import-0001", nil, false, 0)
		if err != nil || historical.Accepted != 3 || historical.Outcomes[0].ResultVersion != 2 {
			t.Fatalf("historical immutable receipt changed: %+v %v", historical, err)
		}
		var name, price string
		var stock, version int64
		if err = independent.QueryRowContext(ctx, "SELECT p.name,o.price_yer::text,o.stock_units,o.draft_version FROM "+schema+".offers o JOIN "+schema+".products p ON p.id=o.product_id WHERE o.id=$1", a.ID).Scan(&name, &price, &stock, &version); err != nil || name != a.Name || price != "124" || stock != 5 || version != 3 {
			t.Fatalf("canonical owner readback mismatch: %s %s %d %d %v", name, price, stock, version, err)
		}
	})
}

func TestCatalogImportStoredManifestRequiresExactRepresentation(t *testing.T) {
	change := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("a", 64), Rows: []MerchantCatalogImportRow{{Row: 2, Name: "", PriceYER: "", StockUnits: ""}}}
	manifest, digest, err := encodeCatalogImportManifest("import-0001", change)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		strings.Replace(string(manifest), `"name":"",`, "", 1),
		strings.Replace(string(manifest), `"name":""`, `"name":null`, 1),
		strings.Replace(string(manifest), `"name":""`, `"Name":""`, 1),
		strings.Replace(string(manifest), `"name":""`, `"name":"other","name":""`, 1),
		strings.Replace(string(manifest), `"name":""`, `"name":"","unknown":true`, 1),
		strings.Replace(string(manifest), `"name":""`, `"name":"","offerId":null`, 1),
		strings.Replace(string(manifest), `"name":""`, `"name":"","expectedVersion":0`, 1),
		strings.Replace(string(manifest), `"name":""`, `"name":"","sourceIssue":""`, 1),
	} {
		if _, err := decodeCatalogImportManifest("import-0001", digest, []byte(bad)); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Errorf("ambiguous manifest admitted: %s", bad)
		}
	}
	if _, err := decodeCatalogImportManifest("import-0001", digest, manifest); err != nil {
		t.Fatal(err)
	}
}

func TestCatalogImportOutcomeAdmissionRejectsImpossibleFacts(t *testing.T) {
	selected := MerchantCatalogImportRow{Row: 2, Name: "Milk", PriceYER: "100", StockUnits: "2", OfferID: "of-a", ExpectedVersion: 1}
	unselected := MerchantCatalogImportRow{Row: 2, Name: "Milk", PriceYER: "100", StockUnits: "2"}
	malformed := MerchantCatalogImportRow{Row: 2, SourceIssue: "INVALID_ROW"}
	for _, tc := range []struct {
		row            MerchantCatalogImportRow
		status, reason string
		valid          bool
	}{
		{selected, "HELD", "UNKNOWN", false},
		{selected, "HELD", "", false},
		{selected, "HELD", "UNSELECTED", false},
		{unselected, "HELD", "INELIGIBLE", false},
		{unselected, "FAILED", "OPERATION_CONFLICT", false},
		{malformed, "HELD", "DUPLICATE", false},
		{malformed, "HELD", "INVALID_VALUES", true},
		{selected, "HELD", "STALE_VERSION_OR_NAME", true},
		{selected, "FAILED", "OPERATION_CONFLICT", true},
		{unselected, "HELD", "UNSELECTED", true},
		{unselected, "HELD", "DUPLICATE", true},
	} {
		result := MerchantCatalogImportResult{Total: 1, Outcomes: []MerchantCatalogImportOutcome{{Row: 2, Status: tc.status, Reason: tc.reason}}}
		err := result.projectPage(0, result.prepareRows([]MerchantCatalogImportRow{tc.row}, map[int]bool{2: tc.reason == importDuplicate}))
		if tc.valid && err != nil || !tc.valid && !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Errorf("row %+v status %s reason %q: got %v want valid=%v", tc.row, tc.status, tc.reason, err, tc.valid)
		}
	}
}

func TestCatalogImportWholeRunProjection(t *testing.T) {
	outcomes := make([]MerchantCatalogImportOutcome, 27)
	rows := make([]MerchantCatalogImportRow, 27)
	for i := range rows {
		rows[i] = MerchantCatalogImportRow{Row: i + 2, Name: fmt.Sprintf("row-%d", i), PriceYER: "100", StockUnits: "2"}
	}
	for i := range outcomes {
		outcomes[i] = MerchantCatalogImportOutcome{Row: i + 2, Status: "HELD", Reason: "UNSELECTED"}
	}
	rows[0].OfferID = "of-a"
	rows[0].ExpectedVersion = 1
	outcomes[0] = MerchantCatalogImportOutcome{Row: 2, Status: "ACCEPTED", Reason: "UPDATED", OfferID: "of-a", ResultVersion: 2}
	rows[26].OfferID = "of-b"
	rows[26].ExpectedVersion = 1
	outcomes[26] = MerchantCatalogImportOutcome{Row: 28, Status: "FAILED", Reason: "OPERATION_CONFLICT"}
	for _, offset := range []int{0, 25, 27, 5000} {
		result := MerchantCatalogImportResult{Total: 27, Outcomes: outcomes}
		if err := result.projectPage(offset, result.prepareRows(rows, nil)); err != nil {
			t.Fatal(err)
		}
		if result.Processed != 27 || result.Accepted != 1 || result.Held != 25 || result.Failed != 1 ||
			result.Offset != min(offset, 27) || len(result.Outcomes) != min(25, 27-result.Offset) {
			t.Fatalf("incorrect projection: %+v", result)
		}
	}
	terminal := MerchantCatalogImportResult{Total: 1, Outcomes: []MerchantCatalogImportOutcome{{
		Row: 2, Status: "ACCEPTED", Reason: "UPDATED", OfferID: "of-a", ResultVersion: jsonwire.MaxExactInteger,
	}}}
	terminalRows := []MerchantCatalogImportRow{{Row: 2, Name: "Milk", PriceYER: "100", StockUnits: "2", OfferID: "of-a", ExpectedVersion: jsonwire.MaxExactInteger - 1}}
	if err := terminal.projectPage(0, terminal.prepareRows(terminalRows, nil)); err != nil || terminal.Accepted != 1 || terminal.Outcomes[0].ResultVersion != jsonwire.MaxExactInteger {
		t.Fatalf("maximum safe import result version rejected: %+v, %v", terminal, err)
	}
	for _, bad := range []MerchantCatalogImportResult{
		{Total: 26, Outcomes: outcomes},
		{Total: 1, Outcomes: []MerchantCatalogImportOutcome{{Row: 2, Status: "UNKNOWN"}}},
		{Total: 1, Outcomes: []MerchantCatalogImportOutcome{{Row: 3, Status: "HELD"}}},
		{Total: 1, Outcomes: []MerchantCatalogImportOutcome{{Row: 2, Status: "ACCEPTED", Reason: "UPDATED", OfferID: "of-a", ResultVersion: 3}}},
		{Total: 1, Outcomes: []MerchantCatalogImportOutcome{{Row: 2, Status: "ACCEPTED", Reason: "UPDATED", OfferID: "of-a", ResultVersion: jsonwire.MaxExactInteger + 1}}},
	} {
		badRows := make([]MerchantCatalogImportRow, bad.Total)
		for i := range badRows {
			badRows[i] = MerchantCatalogImportRow{Row: i + 2, Name: fmt.Sprintf("row-%d", i), PriceYER: "100", StockUnits: "2"}
		}
		if bad.Total == 1 && len(bad.Outcomes) == 1 && bad.Outcomes[0].Status == "ACCEPTED" {
			badRows[0].OfferID, badRows[0].ExpectedVersion = "of-a", 1
		}
		if err := bad.projectPage(0, bad.prepareRows(badRows, nil)); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
			t.Fatalf("invalid durable receipt admitted: %+v, %v", bad, err)
		}
	}
}

func TestCatalogImportOwnerJSONEscapeBudget(t *testing.T) {
	for _, tc := range []struct {
		name         string
		below, above int
	}{
		{strings.Repeat("<", 4096), 340, 341},
		{strings.Repeat("<>&\u2028\u2029", 455), 610, 615},
	} {
		for _, count := range []int{tc.below, tc.above} {
			change := MerchantCatalogImportChange{SourceSHA256: strings.Repeat("a", 64)}
			for i := 0; i < count; i++ {
				change.Rows = append(change.Rows, MerchantCatalogImportRow{Row: i + 2, Name: tc.name, PriceYER: "1", StockUnits: "0"})
			}
			raw, err := json.Marshal(change)
			if err != nil {
				t.Fatal(err)
			}
			_, _, err = encodeCatalogImportManifest("import-0001", change)
			if count == tc.below {
				if len(raw) > 8*1024*1024 || err != nil {
					t.Fatalf("valid owner representation: bytes=%d err=%v", len(raw), err)
				}
			} else if len(raw) <= 8*1024*1024 || !errors.Is(err, ErrInvalidCatalogChange) {
				t.Fatalf("oversized owner representation: bytes=%d err=%v", len(raw), err)
			}
		}
	}
}

func TestCatalogImportRejectsUncommittableProgressAndDuplicateSelectedTargets(t *testing.T) {
	rows := make([]MerchantCatalogImportRow, 26)
	outcomes := make([]MerchantCatalogImportOutcome, 26)
	for i := range rows {
		rows[i] = MerchantCatalogImportRow{Row: i + 2, Name: fmt.Sprintf("row-%d", i), PriceYER: "100", StockUnits: "2"}
		outcomes[i] = MerchantCatalogImportOutcome{Row: i + 2, Status: "HELD", Reason: importUnselected}
	}
	for _, count := range []int{0, 1, 24, 25, 26} {
		result := MerchantCatalogImportResult{Total: 26, Outcomes: append([]MerchantCatalogImportOutcome{}, outcomes[:count]...)}
		err := result.projectPage(0, result.prepareRows(rows, nil))
		valid := count == 0 || count == 25 || count == 26
		if (err == nil) != valid {
			t.Errorf("processed %d: expected valid=%t, got %v", count, valid, err)
		}
	}
	rows[0].OfferID, rows[0].ExpectedVersion = "of-a", 1
	rows[25].OfferID, rows[25].ExpectedVersion = "of-a", 2
	outcomes[0] = MerchantCatalogImportOutcome{Row: 2, Status: "ACCEPTED", Reason: importUpdated, OfferID: "of-a", ResultVersion: 2}
	result := MerchantCatalogImportResult{Total: 26, Outcomes: outcomes[:25]}
	if err := result.projectPage(0, result.prepareRows(rows, map[int]bool{2: true, 27: true})); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Errorf("accepted duplicated selection across chunks: %v", err)
	}
}

func TestCatalogImportDurableDuplicateDecision(t *testing.T) {
	rows := []MerchantCatalogImportRow{{Row: 2, Name: "Milk", PriceYER: "100", StockUnits: "2", OfferID: "of-a", ExpectedVersion: 1}, {Row: 3, Name: "Milk", PriceYER: "100", StockUnits: "2", OfferID: "of-a", ExpectedVersion: 1}}
	for _, reason := range []string{importDuplicate, importInvalidValues, importIneligible} {
		result := MerchantCatalogImportResult{Total: 2, Outcomes: []MerchantCatalogImportOutcome{
			{Row: 2, Status: "HELD", Reason: reason}, {Row: 3, Status: "HELD", Reason: importDuplicate},
		}}
		err := result.projectPage(0, result.prepareRows(rows, map[int]bool{2: true, 3: true}))
		if (err == nil) != (reason == importDuplicate) {
			t.Fatalf("duplicate reason %s: %v", reason, err)
		}
	}
	result := MerchantCatalogImportResult{Total: 1, Outcomes: []MerchantCatalogImportOutcome{{Row: 2, Status: "HELD", Reason: importDuplicate}}}
	if err := result.projectPage(0, result.prepareRows(rows[:1], nil)); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("unproved duplicate: %v", err)
	}
}

func TestCatalogImportOutcomeMatchesImmutableRowDecision(t *testing.T) {
	valid := MerchantCatalogImportRow{Row: 2, Name: "Milk", PriceYER: "100", StockUnits: "2"}
	selected := valid
	selected.OfferID, selected.ExpectedVersion = "of-a", 1
	badPrice := selected
	badPrice.PriceYER = "01"
	badStock := selected
	badStock.StockUnits = "-1"
	badName := valid
	badName.Name = ""
	malformed := valid
	malformed.SourceIssue = "INVALID_ROW"
	for _, tc := range []struct {
		name      string
		row       MerchantCatalogImportRow
		duplicate bool
		outcome   MerchantCatalogImportOutcome
		want      bool
	}{
		{"unselected", valid, false, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importUnselected}, true},
		{"unselected false invalid", valid, false, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importInvalidValues}, false},
		{"duplicate", valid, true, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importDuplicate}, true},
		{"duplicate false invalid", selected, true, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importInvalidValues}, false},
		{"invalid price", badPrice, false, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importInvalidValues}, true},
		{"invalid price accepted", badPrice, false, MerchantCatalogImportOutcome{Row: 2, Status: "ACCEPTED", Reason: importUpdated, OfferID: "of-a", ResultVersion: 2}, false},
		{"invalid price conflict", badPrice, false, MerchantCatalogImportOutcome{Row: 2, Status: "FAILED", Reason: importOperationConflict}, false},
		{"invalid stock stale", badStock, false, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importStaleVersionOrName}, false},
		{"invalid name unselected", badName, false, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importUnselected}, false},
		{"invalid before duplicate", badStock, true, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importInvalidValues}, true},
		{"invalid falsely duplicate", badStock, true, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importDuplicate}, false},
		{"malformed", malformed, true, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importInvalidValues}, true},
		{"selected stale", selected, false, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importStaleVersionOrName}, true},
		{"selected false invalid", selected, false, MerchantCatalogImportOutcome{Row: 2, Status: "HELD", Reason: importInvalidValues}, false},
		{"selected accepted", selected, false, MerchantCatalogImportOutcome{Row: 2, Status: "ACCEPTED", Reason: importUpdated, OfferID: "of-a", ResultVersion: 2}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := MerchantCatalogImportResult{ActorID: "merchant-a", StoreID: "store-a", RunID: "import-0001", Total: 1, Outcomes: []MerchantCatalogImportOutcome{tc.outcome}}
			err := result.projectPage(0, result.prepareRows([]MerchantCatalogImportRow{tc.row}, map[int]bool{2: tc.duplicate}))
			if (err == nil) != tc.want {
				t.Fatalf("admission=%v want=%v", err, tc.want)
			}
		})
	}
}
