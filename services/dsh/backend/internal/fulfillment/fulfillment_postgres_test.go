package fulfillment

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/dispatch"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	"github.com/lib/pq"
)

func assertSQLState(t *testing.T, err error, want string) {
	t.Helper()
	var pqErr *pq.Error
	if !errors.As(err, &pqErr) || string(pqErr.Code) != want {
		t.Fatalf("expected SQLSTATE %s, got %v", want, err)
	}
}

func TestFulfillmentCustodyAndCompletionRealPostgres(t *testing.T) {
	dsn := os.Getenv("BTHWANI_FULFILLMENT_TEST_DATABASE_URL")
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || dsn == "" {
		t.Skip("NOT_RUN: requires isolated PostgreSQL 18 fulfillment test stage")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()

	const schema = "dsh_test_fulfillment"
	baselineDir := os.Getenv("BTHWANI_DSH_BASELINE_DIR")
	if baselineDir == "" {
		baselineDir = filepath.Join("..", "..", "..", "database", "schema")
	}
	if err := ownerbootstrap.BootstrapFresh(ctx, db, schema, baselineDir); err != nil {
		t.Fatalf("BootstrapFresh: %v", err)
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, strings.ReplaceAll(q, "__SCHEMA__", schema), args...); err != nil {
			t.Fatalf("fixture sql failed: %v", err)
		}
	}
	exec(`INSERT INTO __SCHEMA__.service_cities(id, active) VALUES ('sanaa', true)`)
	exec(`INSERT INTO __SCHEMA__.verticals(id, active) VALUES ('grocery', true)`)
	exec(`INSERT INTO __SCHEMA__.stores(id, owner_actor_id, city_id, vertical_id, relation, name)
		VALUES ('store-a', 'merchant-1', 'sanaa', 'grocery', 'MARKETPLACE', 'متجر أ'),
		       ('store-b', 'merchant-2', 'sanaa', 'grocery', 'MARKETPLACE', 'متجر ب')`)
	exec(`INSERT INTO __SCHEMA__.customer_carts(actor_id, store_id, version)
		VALUES ('customer-1', 'store-a', 1), ('customer-2', 'store-a', 1)`)
	exec(`INSERT INTO __SCHEMA__.captain_standing(actor_id, status, version, changed_by_actor, change_reason) VALUES
		('captain-a', 'APPROVED', 2, 'operator-1', 'approved'),
		('captain-b', 'APPROVED', 2, 'operator-1', 'approved')`)

	seedOrder := func(hexSuffix, customer, mode string, ready bool) string {
		t.Helper()
		checkoutID := "checkout-" + hexSuffix
		orderID := "order-" + hexSuffix
		reqHash := sha256.Sum256([]byte(checkoutID))
		quotePayload := []byte(`{"totalYer":"750"}`)
		quoteDigest := sha256.Sum256(quotePayload)
		exec(`INSERT INTO __SCHEMA__.checkout_intents
			(checkout_id, operation_id, actor_id, store_id, cart_version, sales_channel, recipient_purpose, fulfillment_mode, request_hash)
			VALUES ($1,$2,$3,'store-a',1,'MARKETPLACE','SELF',$4,$5)`,
			checkoutID, "op-"+hexSuffix, customer, mode, reqHash[:])
		exec(`INSERT INTO __SCHEMA__.orders
			(checkout_id, quote_version, quote_expires_at, agreement_version, cancellation_policy, quote_payload, quote_digest)
			VALUES ($1, 1, clock_timestamp() + interval '1 hour', 1, 'OPERATIONS_ONLY', $2, $3)`,
			checkoutID, quotePayload, hex.EncodeToString(quoteDigest[:]))
		if ready {
			readyStage := "READY_FOR_DISPATCH"
			if mode == "CUSTOMER_PICKUP" {
				readyStage = "READY_FOR_PICKUP"
			}
			exec(`INSERT INTO __SCHEMA__.order_transitions(order_id, version, acting_actor_id, operation_id, action, stage) VALUES
				($1, 2, 'merchant-1', $2, 'ACCEPT', 'MERCHANT_ACCEPTED'),
				($1, 3, 'merchant-1', $3, 'START_PREPARATION', 'PREPARING'),
				($1, 4, 'merchant-1', $4, 'MARK_READY', $5)`,
				orderID, "tr-acc-"+hexSuffix[:8], "tr-prep-"+hexSuffix[:8], "tr-rdy-"+hexSuffix[:8], readyStage)
		}
		return orderID
	}

	deliveryOrder := seedOrder("aaaa1111111111111111111111111111", "customer-1", "BTHWANI_CAPTAIN", true)
	deliveryOrder2 := seedOrder("eeee5555555555555555555555555555", "customer-2", "BTHWANI_CAPTAIN", true)
	pickupOrder1 := seedOrder("bbbb2222222222222222222222222222", "customer-1", "CUSTOMER_PICKUP", true)
	pickupOrder2 := seedOrder("cccc3333333333333333333333333333", "customer-2", "CUSTOMER_PICKUP", true)
	pickupNotReady := seedOrder("dddd4444444444444444444444444444", "customer-1", "CUSTOMER_PICKUP", false)

	disp, err := dispatch.NewStore(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	fulf, err := NewStore(db, schema)
	if err != nil {
		t.Fatal(err)
	}

	// Dispatch and assign deliveryOrder to captain-a.
	future := time.Now().Add(5 * time.Minute).UTC()
	if _, err := disp.IssueOffer(ctx, "offer-handoff-1", deliveryOrder, "captain-a", "batch-h001", "Sana'a - Hadda", future); err != nil {
		t.Fatal(err)
	}
	if _, err := disp.AcceptOffer(ctx, "offer-handoff-1", "captain-a", "assign-handoff-1", "op-acc-h001"); err != nil {
		t.Fatal(err)
	}

	pickupProof := strings.Repeat("1", 64)
	deliverProof := strings.Repeat("2", 64)
	custPickupProof := strings.Repeat("3", 64)

	// 1. Captain cannot pick up before Store confirms handoff; delivery cannot complete before custody.
	if _, err := fulf.CompleteCaptainPickup(ctx, "assign-handoff-1", "captain-a", "op-pick-early", pickupProof); err == nil {
		t.Fatal("captain picked up before store confirmation")
	} else {
		assertSQLState(t, err, "23514")
	}
	if _, err := fulf.RecordDeliveryOutcome(ctx, "assign-handoff-1", "captain-a", "DELIVERED", "op-del-early", deliverProof, ""); err == nil {
		t.Fatal("delivery completed before custody")
	} else {
		assertSQLState(t, err, "23514")
	}

	// 2. Wrong Store, foreign Merchant, and mismatched Order rejected; owning Store confirms handoff + idempotent replay.
	if _, err := fulf.ConfirmStoreHandoff(ctx, "assign-handoff-1", deliveryOrder, "store-b", "merchant-2", "op-sh-wrong", 2); err == nil {
		t.Fatal("wrong store confirmed handoff")
	} else {
		assertSQLState(t, err, "42501")
	}
	if _, err := fulf.ConfirmStoreHandoff(ctx, "assign-handoff-1", deliveryOrder, "store-a", "merchant-2", "op-sh-foreign-actor", 2); err == nil {
		t.Fatal("foreign merchant confirmed handoff on store-a")
	} else {
		assertSQLState(t, err, "42501")
	}
	if _, err := fulf.ConfirmStoreHandoff(ctx, "assign-handoff-1", pickupOrder1, "store-a", "merchant-1", "op-sh-wrong-order", 2); err == nil {
		t.Fatal("mismatched order confirmed handoff")
	} else {
		assertSQLState(t, err, "23514")
	}

	// An uncommitted standing change must fence the entire new custody
	// decision. The losing probe rolls back even on an unexpected success.
	assertStandingFence := func(name, command string, args ...any) {
		t.Helper()
		t.Run(name, func(t *testing.T) {
			hold, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer hold.Rollback()
			if _, err := hold.ExecContext(ctx, "UPDATE "+schema+".captain_standing SET status='SUSPENDED',version=3 WHERE actor_id='captain-a'"); err != nil {
				t.Fatal(err)
			}
			probe, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer probe.Rollback()
			if _, err := probe.ExecContext(ctx, "SET LOCAL lock_timeout='200ms'"); err != nil {
				t.Fatal(err)
			}
			var state string
			err = probe.QueryRowContext(ctx, command, args...).Scan(&state)
			var pqErr *pq.Error
			if !errors.As(err, &pqErr) || string(pqErr.Code) != "55P03" {
				t.Errorf("fresh custody did not serialize: state=%s err=%v", state, err)
			}
		})
	}
	assertStandingFence("handoff serializes with standing change", "SELECT "+schema+".confirm_store_handoff($1,$2,$3,$4,$5,$6)", "assign-handoff-1", deliveryOrder, "store-a", "merchant-1", "op-sh-probe", 3)
	if res, err := fulf.ConfirmStoreHandoff(ctx, "assign-handoff-1", deliveryOrder, "store-a", "merchant-1", "op-sh-0001", 3); err != nil || res != "HANDOFF_CONFIRMED" {
		t.Fatalf("confirm store handoff: %s %v", res, err)
	}
	if res, err := fulf.ConfirmStoreHandoff(ctx, "assign-handoff-1", deliveryOrder, "store-a", "merchant-1", "op-sh-0001", 3); err != nil || res != "REPLAYED" {
		t.Fatalf("confirm store handoff replay: %s %v", res, err)
	}

	assertStandingFence("pickup serializes with standing change", "SELECT "+schema+".complete_captain_pickup($1,$2,$3,$4)", "assign-handoff-1", "captain-a", "op-pick-probe", pickupProof)

	// 3. Wrong Captain rejected; assigned Captain completes custody transfer + replay.
	if _, err := fulf.CompleteCaptainPickup(ctx, "assign-handoff-1", "captain-b", "op-pick-wrong", pickupProof); err == nil {
		t.Fatal("wrong captain completed pickup")
	} else {
		assertSQLState(t, err, "42501")
	}
	if res, err := fulf.CompleteCaptainPickup(ctx, "assign-handoff-1", "captain-a", "op-pick-0001", pickupProof); err != nil || res != "PICKED_UP" {
		t.Fatalf("complete captain pickup: %s %v", res, err)
	}
	if res, err := fulf.CompleteCaptainPickup(ctx, "assign-handoff-1", "captain-a", "op-pick-0001", pickupProof); err != nil || res != "REPLAYED" {
		t.Fatalf("complete captain pickup replay: %s %v", res, err)
	}

	// 4. Post-custody guard: ordinary assignment release is FORBIDDEN after custody!
	if _, err := disp.ReleaseAssignment(ctx, "assign-handoff-1", "operator-1", "op-rel-after-custody", "illegal post-custody release"); err == nil {
		t.Fatal("post-custody assignment release was admitted")
	} else {
		assertSQLState(t, err, "23514")
	}

	// 5. Final-mile delivery outcome: wrong Captain rejected; custody Captain records DELIVERED once + replay; conflict rejected.
	if _, err := fulf.RecordDeliveryOutcome(ctx, "assign-handoff-1", "captain-b", "DELIVERED", "op-del-wrong", deliverProof, ""); err == nil {
		t.Fatal("wrong captain recorded delivery")
	} else {
		assertSQLState(t, err, "42501")
	}
	if res, err := fulf.RecordDeliveryOutcome(ctx, "assign-handoff-1", "captain-a", "DELIVERED", "op-del-0001", deliverProof, "handed to customer"); err != nil || res != "DELIVERED" {
		t.Fatalf("record delivery outcome: %s %v", res, err)
	}
	if res, err := fulf.RecordDeliveryOutcome(ctx, "assign-handoff-1", "captain-a", "DELIVERED", "op-del-0001", deliverProof, "handed to customer"); err != nil || res != "REPLAYED" {
		t.Fatalf("record delivery replay: %s %v", res, err)
	}
	if _, err := fulf.RecordDeliveryOutcome(ctx, "assign-handoff-1", "captain-a", "FAILED_RETURNED_TO_STORE", "op-del-0002", strings.Repeat("9", 64), ""); err == nil {
		t.Fatal("conflicting second delivery outcome admitted")
	} else {
		assertSQLState(t, err, "23505")
	}
	// Terminal Order cannot be re-dispatched, while the Captain is freed to accept a second Order!
	if _, err := disp.IssueOffer(ctx, "offer-redisp-1", deliveryOrder, "captain-b", "batch-h002", "Sana'a - Hadda", future); err == nil {
		t.Fatal("already-delivered order was re-dispatched")
	} else {
		assertSQLState(t, err, "23505")
	}
	if res, err := disp.IssueOffer(ctx, "offer-handoff-2", deliveryOrder2, "captain-a", "batch-h003", "Sana'a - Hadda", future); err != nil || res != "OFFERED" {
		t.Fatalf("captain-a remained locked after completing delivery: %s %v", res, err)
	}
	if res, err := disp.AcceptOffer(ctx, "offer-handoff-2", "captain-a", "assign-handoff-2", "op-acc-h002"); err != nil || res != "ASSIGNED" {
		t.Fatalf("captain-a could not accept second order after delivery: %s %v", res, err)
	}

	// 6. CUSTOMER_PICKUP on the same Order engine: non-ready, wrong mode, wrong Customer, and proof reuse rejected.
	if _, err := fulf.CompleteCustomerPickup(ctx, pickupNotReady, "store-a", "customer-1", "merchant-1", "op-cp-notrdy", custPickupProof); err == nil {
		t.Fatal("non-ready customer pickup admitted")
	} else {
		assertSQLState(t, err, "23514")
	}
	if _, err := fulf.CompleteCustomerPickup(ctx, deliveryOrder, "store-a", "customer-1", "merchant-1", "op-cp-wrongmode", custPickupProof); err == nil {
		t.Fatal("BTHWANI_CAPTAIN order admitted customer pickup")
	} else {
		assertSQLState(t, err, "23514")
	}
	if _, err := fulf.CompleteCustomerPickup(ctx, pickupOrder1, "store-a", "customer-2", "merchant-1", "op-cp-wrongcust", custPickupProof); err == nil {
		t.Fatal("wrong customer admitted customer pickup")
	} else {
		assertSQLState(t, err, "42501")
	}
	if _, err := fulf.CompleteCustomerPickup(ctx, pickupOrder1, "store-a", "customer-1", "merchant-2", "op-cp-foreign-merch", custPickupProof); err == nil {
		t.Fatal("foreign merchant admitted customer pickup on store-a")
	} else {
		assertSQLState(t, err, "42501")
	}
	if res, err := fulf.CompleteCustomerPickup(ctx, pickupOrder1, "store-a", "customer-1", "merchant-1", "op-cp-0001", custPickupProof); err != nil || res != "PICKED_UP_BY_CUSTOMER" {
		t.Fatalf("complete customer pickup: %s %v", res, err)
	}
	if res, err := fulf.CompleteCustomerPickup(ctx, pickupOrder1, "store-a", "customer-1", "merchant-1", "op-cp-0001", custPickupProof); err != nil || res != "REPLAYED" {
		t.Fatalf("complete customer pickup replay: %s %v", res, err)
	}
	// Proof digest cannot be reused on another Order!
	if _, err := fulf.CompleteCustomerPickup(ctx, pickupOrder2, "store-a", "customer-2", "merchant-1", "op-cp-0002", custPickupProof); err == nil {
		t.Fatal("reused customer pickup proof digest admitted on second order")
	} else {
		assertSQLState(t, err, "23505")
	}
}
