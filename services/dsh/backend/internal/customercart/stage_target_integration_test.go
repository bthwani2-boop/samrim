package customercart

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/orders"
	"github.com/lib/pq"
)

// The existing disposable order fixture supplies synthetic confirmation only.
// This tests durable target approvals and pins, not checkout or live admission.
func verifyStageTargetPersistence(t *testing.T, ctx context.Context, db *sql.DB, schema string) {
	t.Helper()
	prefix := pq.QuoteIdentifier(schema)
	table := prefix + ".order_stage_target_versions"
	operator := identityaccess.VerifiedActor{Subject: "operator-target-proof", Role: identityaccess.OperatorRole}
	merchant := identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}
	customer := "target-proof-customer"
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO "+prefix+".customer_carts(actor_id,store_id,version) VALUES($1,'store-a',1)", customer)
	payload := []byte(`{"fixture":"synthetic-stage-target-proof"}`)
	digest := fmt.Sprintf("%x", sha256.Sum256(payload))
	create := func(n int, mode orders.FulfillmentMode) string {
		t.Helper()
		suffix := fmt.Sprintf("%032x", n)
		checkout := "checkout-" + suffix
		exec("INSERT INTO "+prefix+".checkout_intents(checkout_id,operation_id,actor_id,store_id,cart_version,sales_channel,recipient_purpose,fulfillment_mode,request_hash) VALUES($1,$2,$3,'store-a',1,'MARKETPLACE','SELF',$4,$5)", checkout, "stage-proof-"+suffix, customer, mode, make([]byte, 32))
		// A supplied target ID cannot override the actual owner-selected pin.
		exec("INSERT INTO "+prefix+".orders(checkout_id,quote_version,quote_expires_at,agreement_version,cancellation_policy,quote_payload,quote_digest,stage_target_id) VALUES($1,1,statement_timestamp()+interval '1 minute',1,'OPERATIONS_ONLY',$2,$3,999999999)", checkout, payload, digest)
		return "order-" + suffix
	}
	assertPin := func(order string, version int64, mode orders.FulfillmentMode, stage orders.Stage, want int64) {
		t.Helper()
		event := "SELECT stage_target_id,confirmed_at AS started FROM " + prefix + ".orders WHERE order_id=$1"
		args := []any{order}
		if version > 1 {
			event = "SELECT stage_target_id,occurred_at AS started FROM " + prefix + ".order_transitions WHERE order_id=$1 AND version=$2"
			args = append(args, version)
		}
		var got int64
		var correct bool
		err := db.QueryRowContext(ctx, "SELECT COALESCE(p.version,0),COALESCE(p.fulfillment_mode=$"+fmt.Sprint(len(args)+1)+" AND p.stage=$"+fmt.Sprint(len(args)+2)+" AND p.effective_at<=e.started,p.id IS NULL) FROM ("+event+") e LEFT JOIN "+table+" p ON p.id=e.stage_target_id", append(args, mode, stage)...).Scan(&got, &correct)
		if err != nil || got != want || !correct {
			t.Fatalf("pin %s/%d got %d correct %t want %d: %v", order, version, got, correct, want, err)
		}
	}
	record := func(actor identityaccess.VerifiedActor, change orders.StageTargetChange, commit bool) (orders.StageTargetReceipt, error) {
		tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
		if err != nil {
			return orders.StageTargetReceipt{}, err
		}
		defer tx.Rollback()
		receipt, err := orders.RecordStageTarget(ctx, tx, schema, actor, change)
		if err == nil && commit {
			err = tx.Commit()
		}
		return receipt, err
	}
	approve := func(change orders.StageTargetChange) orders.StageTargetReceipt {
		t.Helper()
		got, err := record(operator, change, true)
		if err != nil || got.Replay || got.Target.Version != change.ExpectedVersion+1 || got.Target.Mode != change.Mode || got.Target.Stage != change.Stage || got.Target.TargetMinutes != change.TargetMinutes || got.Target.WarningMinutes != change.WarningMinutes || got.Target.ApprovedBy != operator.Subject || got.Target.Reason != change.Reason || got.Target.EffectiveAt.IsZero() {
			t.Fatalf("approval %+v %v", got, err)
		}
		return got
	}
	advance := func(order string, version int64, action orders.PreparationAction) {
		t.Helper()
		tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		receipt, err := orders.RecordPreparation(ctx, tx, schema, order, "store-a", fmt.Sprintf("target-stage-%d", version), merchant, version, action, orders.AdjustmentsResolved)
		if err != nil || receipt.Replay || receipt.Progress.Version != version+1 {
			t.Fatalf("advance %+v %v", receipt, err)
		}
		if err = tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	for i, tc := range []struct {
		mode  orders.FulfillmentMode
		ready orders.Stage
	}{{orders.BthwaniCaptain, orders.ReadyForDispatch}, {orders.PartnerCaptain, orders.ReadyForStoreCaptain}, {orders.CustomerPickup, orders.ReadyForCustomerPickup}} {
		old := create(100+i*3, tc.mode)
		assertPin(old, 1, tc.mode, orders.Created, 0)
		change := orders.StageTargetChange{Mode: tc.mode, Stage: orders.Created, OperationID: fmt.Sprintf("target-created-%d", i), TargetMinutes: 30, WarningMinutes: 10, Reason: "Reviewed synthetic target"}
		first := approve(change)
		replay, err := record(operator, change, true)
		if err != nil || !replay.Replay || replay.Target != first.Target {
			t.Fatalf("replay %+v %v", replay, err)
		}
		changed := change
		changed.Reason = "Different reason"
		if _, err = record(operator, changed, true); !errors.Is(err, orders.ErrOperationConflict) {
			t.Fatalf("changed replay: %v", err)
		}
		changed = change
		changed.Stage = orders.MerchantAccepted
		if _, err = record(operator, changed, true); !errors.Is(err, orders.ErrOperationConflict) {
			t.Fatalf("cross stage replay: %v", err)
		}
		if _, err = record(merchant, change, true); !errors.Is(err, orders.ErrInvalidCommand) {
			t.Fatalf("Merchant approval: %v", err)
		}
		mid := create(101+i*3, tc.mode)
		assertPin(mid, 1, tc.mode, orders.Created, 1)
		change.ExpectedVersion = 1
		change.TargetMinutes = 40
		results := make(chan error, 2)
		for _, suffix := range []string{"a", "b"} {
			c := change
			c.OperationID = fmt.Sprintf("target-race-%d-%s", i, suffix)
			go func() { _, err := record(operator, c, true); results <- err }()
		}
		a, b := <-results, <-results
		if !((a == nil && errors.Is(b, orders.ErrVersion)) || (b == nil && errors.Is(a, orders.ErrVersion))) {
			t.Fatalf("race: %v %v", a, b)
		}
		newest := create(102+i*3, tc.mode)
		assertPin(newest, 1, tc.mode, orders.Created, 2)
		assertPin(old, 1, tc.mode, orders.Created, 0)
		assertPin(mid, 1, tc.mode, orders.Created, 1)
		for j, stage := range []orders.Stage{orders.MerchantAccepted, orders.Preparing, tc.ready} {
			c := orders.StageTargetChange{Mode: tc.mode, Stage: stage, OperationID: fmt.Sprintf("target-stage-%d-%d", i, j), TargetMinutes: 20, WarningMinutes: 5, Reason: "Reviewed stage"}
			if j == 1 {
				if _, err := record(operator, c, false); err != nil {
					t.Fatal(err)
				}
			}
			approve(c)
			advance(mid, int64(j+1), []orders.PreparationAction{orders.Accept, orders.StartPreparation, orders.MarkReady}[j])
			assertPin(mid, int64(j+2), tc.mode, stage, 1)
			c.ExpectedVersion = 1
			c.OperationID += "-next"
			c.TargetMinutes = 25
			approve(c)
			assertPin(mid, int64(j+2), tc.mode, stage, 1)
		}
		advance(newest, 1, orders.Accept)
		assertPin(newest, 2, tc.mode, orders.MerchantAccepted, 2)
	}
	var count int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&count); err != nil || count != 24 {
		t.Fatalf("approval count %d %v", count, err)
	}
	for _, q := range []string{"UPDATE " + table + " SET target_minutes=1", "DELETE FROM " + table} {
		_, err := db.ExecContext(ctx, q)
		var pg *pq.Error
		if !errors.As(err, &pg) || pg.Code != "P0001" {
			t.Fatalf("immutable target modified: %v", err)
		}
	}
	t.Log("DSH_STAGE_TARGET_PERSISTENCE_PASS immutable_versions=true exact_replay=true competing_versions=true stage_pins=true absent_target_preserved=true")
}
