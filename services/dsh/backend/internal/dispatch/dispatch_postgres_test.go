package dispatch

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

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

func TestCaptainDispatchRealPostgres(t *testing.T) {
	dsn := os.Getenv("BTHWANI_DISPATCH_TEST_DATABASE_URL")
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || dsn == "" {
		t.Skip("NOT_RUN: requires isolated PostgreSQL 18 dispatch test stage")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()

	const schema = "dsh_test_dispatch"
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
	// Seed city, vertical, store, cart, and captains.
	exec(`INSERT INTO __SCHEMA__.service_cities(id, active) VALUES ('sanaa', true)`)
	exec(`INSERT INTO __SCHEMA__.verticals(id, active) VALUES ('grocery', true)`)
	exec(`INSERT INTO __SCHEMA__.stores(id, owner_actor_id, city_id, vertical_id, relation, name)
		VALUES ('store-a', 'merchant-1', 'sanaa', 'grocery', 'MARKETPLACE', 'متجر أ')`)
	exec(`INSERT INTO __SCHEMA__.customer_carts(actor_id, store_id, version) VALUES ('customer-1', 'store-a', 1)`)
	exec(`INSERT INTO __SCHEMA__.captain_standing(actor_id, status, version, changed_by_actor, change_reason) VALUES
		('captain-a', 'APPROVED', 2, 'operator-1', 'approved'),
		('captain-b', 'APPROVED', 2, 'operator-1', 'approved'),
		('captain-pending', 'PENDING', 1, 'operator-1', 'pending')`)

	seedOrder := func(hexSuffix, mode string, ready bool) string {
		t.Helper()
		checkoutID := "checkout-" + hexSuffix
		orderID := "order-" + hexSuffix
		opID := "op-" + hexSuffix
		reqHash := sha256.Sum256([]byte(checkoutID))
		quotePayload := []byte(`{"totalYer":"500"}`)
		quoteDigest := sha256.Sum256(quotePayload)
		exec(`INSERT INTO __SCHEMA__.checkout_intents
			(checkout_id, operation_id, actor_id, store_id, cart_version, sales_channel, recipient_purpose, fulfillment_mode, request_hash)
			VALUES ($1,$2,'customer-1','store-a',1,'MARKETPLACE','SELF',$3,$4)`,
			checkoutID, opID, mode, reqHash[:])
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

	orderReady1 := seedOrder("11111111111111111111111111111111", "BTHWANI_CAPTAIN", true)
	orderReady2 := seedOrder("22222222222222222222222222222222", "BTHWANI_CAPTAIN", true)
	orderNotReady := seedOrder("33333333333333333333333333333333", "BTHWANI_CAPTAIN", false)
	orderPickup := seedOrder("44444444444444444444444444444444", "CUSTOMER_PICKUP", true)

	store, err := NewStore(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(5 * time.Minute).UTC()

	t.Run("owner namespace is transaction local and fails closed", func(t *testing.T) {
		pool, err := sql.Open("postgres", dsn)
		if err != nil {
			t.Fatal(err)
		}
		defer pool.Close()
		pool.SetMaxOpenConns(1)
		if _, err := pool.ExecContext(ctx, "SET search_path TO pg_catalog, public"); err != nil {
			t.Fatal(err)
		}
		assertPath := func() {
			t.Helper()
			var path string
			if err := pool.QueryRowContext(ctx, "SHOW search_path").Scan(&path); err != nil || path != "pg_catalog, public" {
				t.Fatalf("session path changed: %q %v", path, err)
			}
		}
		bound, err := NewStore(pool, schema)
		if err != nil {
			t.Fatal(err)
		}
		offers, err := bound.ListOpenOffersForCaptain(ctx, "captain-a")
		if err != nil || len(offers) != 0 {
			t.Fatalf("owner read failed: %v %v", offers, err)
		}
		assertPath()
		missing, err := NewStore(pool, "dsh_test_dispatch_missing")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := missing.ReadActiveAssignmentForOrder(ctx, orderReady1); err == nil || errors.Is(err, sql.ErrNoRows) {
			t.Fatalf("missing namespace treated as domain result: %v", err)
		}
		assertPath()
		if _, err := pool.ExecContext(ctx, "CREATE TEMP TABLE open_dispatch_offers (offer_id text)"); err != nil {
			t.Fatal(err)
		}
		if _, err := bound.ListOpenOffersForCaptain(ctx, "captain-a"); err == nil {
			t.Fatal("temporary namespace admitted for read")
		}
		if _, err := bound.IssueOffer(ctx, "offer-scope-test", orderReady1, "captain-a", "batch-scope-test", "Sana'a", future); err == nil {
			t.Fatal("temporary namespace admitted for write")
		}
		assertPath()
		var count int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM dsh_test_dispatch.dispatch_offers WHERE offer_id=$1", "offer-scope-test").Scan(&count); err != nil || count != 0 {
			t.Fatalf("rejected command persisted: %d %v", count, err)
		}
	})

	// Expiry is a durable deadline owned by the offer. Historical fixtures
	// cannot be created via IssueOffer after expiry, so seed one past offer
	// explicitly in this fresh isolated schema (never a retained database).
	t.Run("expired offer cannot gain a fresh outcome", func(t *testing.T) {
		exec(`INSERT INTO __SCHEMA__.dispatch_offers
			(offer_id, order_id, captain_actor_id, batch_operation_id, coarse_delivery_area, offered_at, expires_at)
			VALUES ('offer-expired-test',$1,'captain-a','batch-expired-test','Sana''a - Hadda',
				clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute')`, orderReady1)
		open, err := store.ListOpenOffersForCaptain(ctx, "captain-a")
		if err != nil {
			t.Fatal(err)
		}
		for _, offer := range open {
			if offer.OfferID == "offer-expired-test" {
				t.Fatal("expired offer was listed")
			}
		}
		if _, err := store.AcceptOffer(ctx, "offer-expired-test", "captain-a", "assign-expired-test", "op-accept-expired-test"); err == nil {
			t.Error("expired offer was accepted")
		} else {
			assertSQLState(t, err, "23514")
		}
		if state, err := store.DeclineOffer(ctx, "offer-expired-test", "captain-a", "op-decline-expired-test"); err == nil {
			t.Errorf("expired offer obtained a fresh decline state=%s", state)
		} else {
			assertSQLState(t, err, "23514")
		}
		var rows int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".dispatch_offer_outcomes WHERE offer_id='offer-expired-test' AND outcome IN ('ACCEPTED','DECLINED')").Scan(&rows); err != nil {
			t.Fatal(err)
		}
		if rows != 0 {
			t.Errorf("expired offer gained %d false outcome rows", rows)
		}
	})

	// Standing is mutable independently of the per-Order advisory lock.
	// Hold a real competing standing update open: the command must wait
	// rather than read the previous committed APPROVED row and write.
	t.Run("issue and accept serialize with current standing", func(t *testing.T) {
		if state, err := store.IssueOffer(ctx, "offer-standing-lock", orderReady2, "captain-b", "batch-standing-lock", "Sana'a - Hadda", future); err != nil || state != "OFFERED" {
			t.Fatalf("seed live offer: %s %v", state, err)
		}
		hold, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer hold.Rollback()
		if _, err := hold.ExecContext(ctx, "UPDATE "+schema+".captain_standing SET status='SUSPENDED',version=3 WHERE actor_id='captain-b'"); err != nil {
			t.Fatal(err)
		}
		probe := func(name, sqlText string, args ...any) {
			t.Helper()
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			if _, err := tx.ExecContext(ctx, "SET LOCAL lock_timeout='200ms'"); err != nil {
				t.Fatal(err)
			}
			var state string
			err = tx.QueryRowContext(ctx, sqlText, args...).Scan(&state)
			var pqErr *pq.Error
			if !errors.As(err, &pqErr) || string(pqErr.Code) != "55P03" {
				t.Errorf("%s failed to serialize with uncommitted standing change: state=%q err=%v", name, state, err)
			}
		}
		probe("issue", "SELECT "+schema+".issue_dispatch_offer($1,$2,$3,$4,$5,$6)", "offer-standing-probe", orderReady2, "captain-b", "batch-standing-probe", "Sana'a - Hadda", future)
		probe("accept", "SELECT "+schema+".accept_dispatch_offer($1,$2,$3,$4)", "offer-standing-lock", "captain-b", "assign-standing-probe", "op-standing-probe")
		if err := hold.Rollback(); err != nil {
			t.Fatal(err)
		}
		// Replay remains a historical outcome even when its original deadline
		// has elapsed. Seed only an already-recorded disposable history.
		exec(`INSERT INTO __SCHEMA__.dispatch_offers
			(offer_id, order_id, captain_actor_id, batch_operation_id, coarse_delivery_area, offered_at, expires_at)
			VALUES ('offer-historical-decline',$1,'captain-a','batch-historical-decline','Sana''a - Hadda',
				clock_timestamp()-interval '3 minutes',clock_timestamp()-interval '1 minute')`, orderReady1)
		exec(`INSERT INTO __SCHEMA__.dispatch_offer_outcomes
			(offer_id,outcome,operation_id,acting_actor_id,recorded_at)
			SELECT offer_id,'DECLINED','op-historical-decline',captain_actor_id,offered_at
			FROM __SCHEMA__.dispatch_offers WHERE offer_id='offer-historical-decline'`)
		if state, err := store.DeclineOffer(ctx, "offer-historical-decline", "captain-a", "op-historical-decline"); err != nil || state != "REPLAYED" {
			t.Fatalf("historical decline replay: %s %v", state, err)
		}
		if _, err := store.DeclineOffer(ctx, "offer-historical-decline", "captain-a", "op-different-decline"); err == nil {
			t.Fatal("conflicting historical decline was accepted")
		} else {
			assertSQLState(t, err, "23505")
		}

		// Remove the fixture from subsequent offer-list assertions through the
		// canonical decline command, leaving the original immutable history.
		if state, err := store.DeclineOffer(ctx, "offer-standing-lock", "captain-b", "op-standing-cleanup"); err != nil || state != "DECLINED" {
			t.Fatalf("decline fixture: %s %v", state, err)
		}
	})

	// Derived outcomes must not share the caller's command namespace. A
	// valid decline can otherwise reserve the synthetic ID of a later
	// unrelated acceptance; long commands can also share a truncated prefix.
	t.Run("automatic outcomes have independent causal identities", func(t *testing.T) {
		exec(`INSERT INTO __SCHEMA__.captain_standing(actor_id,status,version,changed_by_actor,change_reason)
			VALUES ('captain-c','APPROVED',2,'operator-1','approved'),('captain-d','APPROVED',2,'operator-1','approved')`)
		poisonOrder := seedOrder("55555555555555555555555555555555", "BTHWANI_CAPTAIN", true)
		firstOrder := seedOrder("66666666666666666666666666666666", "BTHWANI_CAPTAIN", true)
		secondOrder := seedOrder("77777777777777777777777777777777", "BTHWANI_CAPTAIN", true)
		prefix := strings.Repeat("x", 100)
		poisonID := "sup-" + prefix + "-1"
		issue := func(id, order, actor, batch string) {
			t.Helper()
			if state, err := store.IssueOffer(ctx, id, order, actor, batch, "Sana'a - Hadda", future); err != nil || state != "OFFERED" {
				t.Fatalf("issue %s: %s %v", id, state, err)
			}
		}
		issue("offer-poison-01", poisonOrder, "captain-d", "batch-poison")
		if state, err := store.DeclineOffer(ctx, "offer-poison-01", "captain-d", poisonID); err != nil || state != "DECLINED" {
			t.Fatalf("valid caller operation: %s %v", state, err)
		}
		for _, scenario := range []struct{ order, suffix string }{
			{firstOrder, "first"}, {secondOrder, "second"},
		} {
			win, lose := "offer-winner-"+scenario.suffix, "offer-loser-"+scenario.suffix
			assignment, operation := "assign-"+scenario.suffix, prefix+"-"+scenario.suffix
			issue(win, scenario.order, "captain-c", "batch-"+scenario.suffix)
			issue(lose, scenario.order, "captain-d", "batch-"+scenario.suffix)
			if state, err := store.AcceptOffer(ctx, win, "captain-c", assignment, operation); err != nil || state != "ASSIGNED" {
				t.Fatalf("valid acceptance collided with an unrelated command: %s %v", state, err)
			}
			if state, err := store.AcceptOffer(ctx, win, "captain-c", assignment, operation); err != nil || state != "REPLAYED" {
				t.Fatalf("accept replay: %s %v", state, err)
			}
			var kind, causedBy string
			var commandID sql.NullString
			if err := db.QueryRowContext(ctx, "SELECT outcome,operation_id,caused_by_assignment_id FROM "+schema+".dispatch_offer_outcomes WHERE offer_id=$1", lose).Scan(&kind, &commandID, &causedBy); err != nil || kind != "SUPERSEDED" || commandID.Valid || causedBy != assignment {
				t.Fatalf("derived outcome not bound solely to winning assignment: kind=%s command=%+v cause=%s err=%v", kind, commandID, causedBy, err)
			}
			if state, err := store.ReleaseAssignment(ctx, assignment, "operator-1", "release-"+scenario.suffix, "test recovery"); err != nil || state != "RELEASED" {
				t.Fatalf("release: %s %v", state, err)
			}
		}
		if state, err := store.DeclineOffer(ctx, "offer-poison-01", "captain-d", poisonID); err != nil || state != "REPLAYED" {
			t.Fatalf("original caller operation changed: %s %v", state, err)
		}
	})

	// 1. Mode, readiness, and standing gates.
	if _, err := store.IssueOffer(ctx, "offer-not-ready", orderNotReady, "captain-a", "batch-0001", "Sana'a - Al-Sabeen", future); err == nil {
		t.Fatal("non-ready order admitted offer")
	} else {
		assertSQLState(t, err, "23514")
	}
	if _, err := store.IssueOffer(ctx, "offer-pickup-01", orderPickup, "captain-a", "batch-0001", "Sana'a - Al-Sabeen", future); err == nil {
		t.Fatal("CUSTOMER_PICKUP order admitted platform dispatch offer")
	} else {
		assertSQLState(t, err, "23514")
	}
	if _, err := store.IssueOffer(ctx, "offer-pending-1", orderReady1, "captain-pending", "batch-0001", "Sana'a - Al-Sabeen", future); err == nil {
		t.Fatal("PENDING captain admitted dispatch offer")
	} else {
		assertSQLState(t, err, "23514")
	}
	if _, err := store.IssueOffer(ctx, "offer-past-exp1", orderReady1, "captain-a", "batch-0001", "Sana'a - Al-Sabeen", time.Now().Add(-time.Minute).UTC()); err == nil {
		t.Fatal("already-expired offer admitted")
	} else {
		assertSQLState(t, err, "23514")
	}

	// 2. Issue bounded batch offers to distinct approved Captains + idempotent replay + conflict rejection.
	if res, err := store.IssueOffer(ctx, "offer-o1-capA", orderReady1, "captain-a", "batch-0001", "Sana'a - Al-Sabeen", future); err != nil || res != "OFFERED" {
		t.Fatalf("issue offer A: %s %v", res, err)
	}
	if res, err := store.IssueOffer(ctx, "offer-o1-capA", orderReady1, "captain-a", "batch-0001", "Sana'a - Al-Sabeen", future); err != nil || res != "REPLAYED" {
		t.Fatalf("replay offer A: %s %v", res, err)
	}
	if _, err := store.IssueOffer(ctx, "offer-o1-capA", orderReady1, "captain-a", "batch-0001", "Sana'a - Other", future); err == nil {
		t.Fatal("conflicting offer replay admitted")
	} else {
		assertSQLState(t, err, "23505")
	}
	if res, err := store.IssueOffer(ctx, "offer-o1-capB", orderReady1, "captain-b", "batch-0001", "Sana'a - Al-Sabeen", future); err != nil || res != "OFFERED" {
		t.Fatalf("issue offer B: %s %v", res, err)
	}

	// Verify open offers readback exposes only coarse delivery area.
	openA, err := store.ListOpenOffersForCaptain(ctx, "captain-a")
	if err != nil || len(openA) != 1 || openA[0].CoarseDeliveryArea != "Sana'a - Al-Sabeen" {
		t.Fatalf("open offers for captain-a: %+v %v", openA, err)
	}

	// Wrong Captain cannot accept or decline another Captain's offer.
	if _, err := store.AcceptOffer(ctx, "offer-o1-capA", "captain-b", "assign-wrong-1", "op-wrong-acc1"); err == nil {
		t.Fatal("wrong captain accepted offer")
	} else {
		assertSQLState(t, err, "42501")
	}
	if _, err := store.DeclineOffer(ctx, "offer-o1-capA", "captain-b", "op-wrong-dec1"); err == nil {
		t.Fatal("wrong captain declined offer")
	} else {
		assertSQLState(t, err, "42501")
	}

	// 3. Concurrent acceptance race across captain-a and captain-b for orderReady1 -> exactly 1 winner, loser SUPERSEDED.
	var wg sync.WaitGroup
	start := make(chan struct{})
	results := make([]string, 2)
	errs := make([]error, 2)
	contenders := []struct {
		offer, cap, assign, op string
	}{
		{"offer-o1-capA", "captain-a", "assign-o1-capA", "op-acc-o1-capA"},
		{"offer-o1-capB", "captain-b", "assign-o1-capB", "op-acc-o1-capB"},
	}
	for i, c := range contenders {
		wg.Add(1)
		go func(idx int, item struct{ offer, cap, assign, op string }) {
			defer wg.Done()
			<-start
			results[idx], errs[idx] = store.AcceptOffer(ctx, item.offer, item.cap, item.assign, item.op)
		}(i, c)
	}
	close(start)
	wg.Wait()
	winners := 0
	var winnerIdx int
	for i := range contenders {
		if errs[i] == nil && results[i] == "ASSIGNED" {
			winners++
			winnerIdx = i
		}
	}
	if winners != 1 {
		t.Fatalf("expected exactly 1 atomic winner, got %d (results=%v errs=%v)", winners, results, errs)
	}
	winner := contenders[winnerIdx]
	loser := contenders[1-winnerIdx]

	// Replay of winning accept returns REPLAYED; loser offer is now SUPERSEDED.
	if res, err := store.AcceptOffer(ctx, winner.offer, winner.cap, winner.assign, winner.op); err != nil || res != "REPLAYED" {
		t.Fatalf("winning accept replay: %s %v", res, err)
	}
	var loserOutcome string
	if err := db.QueryRowContext(ctx, fmt.Sprintf("SELECT outcome FROM %s.dispatch_offer_outcomes WHERE offer_id=$1", schema), loser.offer).Scan(&loserOutcome); err != nil || loserOutcome != "SUPERSEDED" {
		t.Fatalf("losing offer outcome=%q err=%v want SUPERSEDED", loserOutcome, err)
	}
	var expiredOutcome string
	if err := db.QueryRowContext(ctx, "SELECT outcome FROM "+schema+".dispatch_offer_outcomes WHERE offer_id='offer-expired-test'").Scan(&expiredOutcome); err != nil || expiredOutcome != "EXPIRED" {
		t.Fatalf("expired sibling outcome=%q err=%v want EXPIRED", expiredOutcome, err)
	}
	active, err := store.ReadActiveAssignmentForOrder(ctx, orderReady1)
	if err != nil || active == nil || active.AssignmentID != winner.assign || active.CaptainActorID != winner.cap {
		t.Fatalf("active assignment mismatch: %+v %v", active, err)
	}
	captainActive, err := store.ReadActiveAssignmentForCaptain(ctx, winner.cap)
	if err != nil || captainActive == nil || captainActive.AssignmentID != winner.assign || captainActive.OrderID != orderReady1 {
		t.Fatalf("active assignment for winner captain mismatch: %+v %v", captainActive, err)
	}
	if loserActive, err := store.ReadActiveAssignmentForCaptain(ctx, loser.cap); err != nil || loserActive != nil {
		t.Fatalf("loser captain unexpectedly has active assignment: %+v %v", loserActive, err)
	}

	// Winning Captain cannot be offered or assigned a second Order while active.
	if _, err := store.IssueOffer(ctx, "offer-o2-busy1", orderReady2, winner.cap, "batch-0002", "Sana'a - Hadda", future); err == nil {
		t.Fatal("busy captain admitted second offer")
	} else {
		assertSQLState(t, err, "23505")
	}

	// 4. Durable decline + replay on orderReady2 for the free Captain.
	if res, err := store.IssueOffer(ctx, "offer-o2-free1", orderReady2, loser.cap, "batch-0002", "Sana'a - Hadda", future); err != nil || res != "OFFERED" {
		t.Fatalf("issue offer on order2: %s %v", res, err)
	}
	if res, err := store.DeclineOffer(ctx, "offer-o2-free1", loser.cap, "op-dec-o2-001"); err != nil || res != "DECLINED" {
		t.Fatalf("decline offer: %s %v", res, err)
	}
	if res, err := store.DeclineOffer(ctx, "offer-o2-free1", loser.cap, "op-dec-o2-001"); err != nil || res != "REPLAYED" {
		t.Fatalf("decline replay: %s %v", res, err)
	}
	if _, err := store.AcceptOffer(ctx, "offer-o2-free1", loser.cap, "assign-declined", "op-acc-declined"); err == nil {
		t.Fatal("declined offer was accepted")
	} else {
		assertSQLState(t, err, "23505")
	}

	// 5. Pre-custody release frees both orderReady1 and winning Captain for re-dispatch.
	if res, err := store.ReleaseAssignment(ctx, winner.assign, "operator-1", "op-rel-o1-001", "reassignment before pickup"); err != nil || res != "RELEASED" {
		t.Fatalf("release assignment: %s %v", res, err)
	}
	if res, err := store.ReleaseAssignment(ctx, winner.assign, "operator-1", "op-rel-o1-001", "reassignment before pickup"); err != nil || res != "REPLAYED" {
		t.Fatalf("release replay: %s %v", res, err)
	}
	if activeAfter, err := store.ReadActiveAssignmentForOrder(ctx, orderReady1); err != nil || activeAfter != nil {
		t.Fatalf("released order still active: %+v %v", activeAfter, err)
	}
	if captainAfter, err := store.ReadActiveAssignmentForCaptain(ctx, winner.cap); err != nil || captainAfter != nil {
		t.Fatalf("released captain still has active assignment: %+v %v", captainAfter, err)
	}
	// Now orderReady1 can be re-offered and accepted by loser.cap.
	if res, err := store.IssueOffer(ctx, "offer-o1-re01", orderReady1, loser.cap, "batch-0003", "Sana'a - Al-Sabeen", future); err != nil || res != "OFFERED" {
		t.Fatalf("re-offer after release: %s %v", res, err)
	}
	if res, err := store.AcceptOffer(ctx, "offer-o1-re01", loser.cap, "assign-o1-re01", "op-acc-o1-re01"); err != nil || res != "ASSIGNED" {
		t.Fatalf("re-accept after release: %s %v", res, err)
	}
}
