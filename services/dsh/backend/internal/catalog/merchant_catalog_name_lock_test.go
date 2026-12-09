package catalog

import (
	"database/sql"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestMerchantCatalogRenameSerializesWithImportCreate(t *testing.T) {
	db, ctx, schema, dsn := testfixture.OrderabilityFixture(t, "rename_lock", 45*time.Second)
	for _, query := range []string{
		"INSERT INTO " + schema + ".service_cities(id,active) VALUES ('sanaa',true)",
		"INSERT INTO " + schema + ".verticals(id,active) VALUES ('grocery',true)",
		"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES ('import-a','merchant-a','sanaa','grocery','MARKETPLACE','Owned',false)",
	} {
		if _, err := db.ExecContext(ctx, query); err != nil {
			t.Fatal(err)
		}
	}

	service := &Catalog{
		identity: catalogTestIdentity{actor: identityaccess.VerifiedActor{
			Subject: "merchant-a",
			Role:    identityaccess.MerchantRole,
		}},
		db:     db,
		schema: schema,
	}
	resolve := storeaccess.NativeMerchantActor(service.identity, "synthetic")
	created, err := service.createCatalogDraft(ctx, resolve, "import-a", MerchantCatalogDraftChange{
		OperationID: "rename-source-0001",
		Name:        "Rename source",
		PriceYER:    "100",
		StockUnits:  1,
	})
	if err != nil {
		t.Fatal(err)
	}

	renameTx, err := service.beginCatalogCommand(ctx, "merchant-a", "import-a")
	if err != nil {
		t.Fatal(err)
	}
	defer renameTx.Rollback()

	const targetName = "Concurrent import target"
	if _, err := service.editCatalogDraftTx(ctx, renameTx, "merchant-a", "import-a", created.Offer.ID, MerchantCatalogDraftEditChange{
		OperationID:     "rename-target-0001",
		ExpectedVersion: 1,
		Name:            targetName,
		PriceYER:        "110",
		StockUnits:      2,
	}, false); err != nil {
		t.Fatal(err)
	}

	contenderDB, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer contenderDB.Close()
	contenderTx, err := contenderDB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer contenderTx.Rollback()
	if err := ownerschema.BindTransaction(ctx, contenderTx, schema); err != nil {
		t.Fatal(err)
	}

	const applicationName = "catalog-import-name-lock-contender"
	if _, err := contenderTx.ExecContext(ctx, "SET LOCAL application_name='"+applicationName+"'"); err != nil {
		t.Fatal(err)
	}

	observerDB, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer observerDB.Close()
	if err := observerDB.PingContext(ctx); err != nil {
		t.Fatal(err)
	}

	decision := classifyCatalogImportRow("merchant-a", "import-a", "rename-import-race-0001", MerchantCatalogImportRow{
		Row:         2,
		Name:        targetName,
		PriceYER:    "75",
		StockUnits:  "1",
		CreateDraft: true,
	}, false)

	type importResult struct {
		outcome MerchantCatalogImportOutcome
		err     error
	}
	completed := make(chan importResult, 1)
	go func() {
		outcome, err := service.processCatalogImportDraftCreation(ctx, contenderTx, "merchant-a", "import-a", decision)
		completed <- importResult{outcome: outcome, err: err}
	}()

	received := false
	defer func() {
		_ = renameTx.Rollback()
		if !received {
			select {
			case <-completed:
			case <-time.After(3 * time.Second):
				t.Error("blocked import did not finish after transaction cleanup")
			}
		}
		_ = contenderTx.Rollback()
	}()

	waiting := false
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case result := <-completed:
			received = true
			t.Fatalf("import creation passed the uncommitted rename: outcome=%+v err=%v", result.outcome, result.err)
		default:
		}

		var waiters int
		if err := observerDB.QueryRowContext(ctx, "SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock' AND wait_event='advisory'", applicationName).Scan(&waiters); err != nil {
			t.Fatal(err)
		}
		if waiters > 0 {
			waiting = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !waiting {
		t.Fatal("import creation did not wait on the rename's shared vertical/name lock")
	}

	if err := service.commitCatalogCommand(ctx, renameTx, resolve, "merchant-a"); err != nil {
		t.Fatal(err)
	}

	var result importResult
	select {
	case result = <-completed:
		received = true
	case <-time.After(3 * time.Second):
		t.Fatal("import creation did not resume after the rename committed")
	}
	if result.err != nil || result.outcome.Status != "HELD" || result.outcome.Reason != importAmbiguousOrChanged ||
		result.outcome.OfferID != "" || result.outcome.ResultVersion != 0 {
		t.Fatalf("import must observe the committed Store-name match: outcome=%+v err=%v", result.outcome, result.err)
	}

	var matches int
	if err := contenderTx.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".products WHERE store_id=$1 AND lower(normalize(btrim(name),NFC))=lower(normalize(btrim($2),NFC))", "import-a", targetName).Scan(&matches); err != nil || matches != 1 {
		t.Fatalf("rename/import name match count=%d err=%v", matches, err)
	}
}
