package customercart

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/orders"
	"github.com/lib/pq"
)

type stageTargetProofIdentity struct {
	orderProofIdentity
	permission func(string, string, []string) error
}

func (i stageTargetProofIdentity) RequireOperatorPermissions(_ context.Context, token, actor string, scopes []string) error {
	return i.permission(token, actor, scopes)
}

func stageTargetReadProof(t *testing.T, db *sql.DB, schema string, operator identityaccess.VerifiedActor, mode orders.FulfillmentMode, stage orders.Stage, version int64, denyAt, wantStatus int) []byte {
	t.Helper()
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	checks, sessions := 0, 0
	identity := stageTargetProofIdentity{
		orderProofIdentity: func() (identityaccess.VerifiedActor, error) { sessions++; return operator, nil },
		permission: func(received, actor string, scopes []string) error {
			expected := []string{"platform_policies", "operations"}
			if received != token || actor != operator.Subject || !reflect.DeepEqual(scopes, expected) {
				t.Fatal("incorrect stage target authority")
			}
			checks++
			if denyAt != 0 && checks == (denyAt+1)/2 {
				return identityaccess.ErrForbidden
			}
			return nil
		},
	}
	mux := http.NewServeMux()
	mux.Handle(orders.StageTargetPath, orders.NewStageTargetHandler(db, schema, identity))
	path := fmt.Sprintf("/v1/operators/order-stage-targets/%s/%s", mode, stage)
	if version != 0 {
		path += fmt.Sprintf("?version=%d", version)
	}
	r := httptest.NewRequest(http.MethodGet, path, nil)
	r.Header.Set("Authorization", "Bearer "+token)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	wantChecks, wantSessions := 2, 2
	if denyAt != 0 {
		wantChecks, wantSessions = (denyAt+1)/2, (denyAt+1)/2
	}
	if w.Code != wantStatus || checks != wantChecks || sessions != wantSessions || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("stage target read %s: %d %s checks=%d sessions=%d", path, w.Code, w.Body, checks, sessions)
	}
	// Both transports must expose the identical owner snapshot or refusal.
	browserChecks := 0
	browserIdentity, browserToken := orderReadProof(t, func() (identityaccess.VerifiedActor, error) {
		browserChecks++
		if denyAt != 0 && browserChecks == (denyAt+1)/2 {
			return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
		}
		return operator, nil
	}, "readOrderStageTarget", true)
	browserMux := http.NewServeMux()
	browserMux.Handle("GET "+orders.StageTargetPath, orders.NewStageTargetHandler(db, schema, browserIdentity))
	const origin = "http://localhost:13000"
	browserRequest := httptest.NewRequest(http.MethodGet, path, nil)
	browserRequest.Header.Set("Authorization", "Bearer "+browserToken)
	browserRequest.Header.Set("Origin", origin)
	browserResponse := httptest.NewRecorder()
	browseraccess.Private(browserMux, map[string]bool{origin: true}).ServeHTTP(browserResponse, browserRequest)
	if browserResponse.Code != wantStatus || browserChecks != wantChecks ||
		browserResponse.Header().Get("Cache-Control") != "no-store" ||
		browserResponse.Header().Get("Access-Control-Allow-Origin") != origin ||
		browserResponse.Body.String() != w.Body.String() {
		t.Fatalf("browser stage target read %s: status=%d body=%s checks=%d", path, browserResponse.Code, browserResponse.Body, browserChecks)
	}
	return w.Body.Bytes()
}

func assertStageTargetProjection(t *testing.T, raw []byte, want any) {
	t.Helper()
	expected, err := json.Marshal(want)
	if err != nil {
		t.Fatal(err)
	}
	var gotValue, wantValue map[string]any
	if err = json.Unmarshal(raw, &gotValue); err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(expected, &wantValue); err != nil || !reflect.DeepEqual(gotValue, wantValue) {
		t.Fatalf("stage target readback %s, want %s (%v)", raw, expected, err)
	}
}

func waitStageTargetLock[T any](t *testing.T, ctx context.Context, db *sql.DB, writerPID, waiterPID int, done <-chan T) {
	t.Helper()
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		var blocked bool
		if err := db.QueryRowContext(ctx, "SELECT $1::integer = ANY(pg_blocking_pids($2::integer))", writerPID, waiterPID).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
		if blocked {
			return
		}
		select {
		case got := <-done:
			t.Fatalf("contender completed before first transaction released its lock: %+v", got)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-ticker.C:
		}
	}
}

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
	prepareCheckout := func(n int, mode orders.FulfillmentMode) (string, string) {
		t.Helper()
		suffix := fmt.Sprintf("%032x", n)
		checkout := "checkout-" + suffix
		exec("INSERT INTO "+prefix+".checkout_intents(checkout_id,operation_id,actor_id,store_id,cart_version,sales_channel,recipient_purpose,fulfillment_mode,request_hash) VALUES($1,$2,$3,'store-a',1,'MARKETPLACE','SELF',$4,$5)", checkout, "stage-proof-"+suffix, customer, mode, make([]byte, 32))
		return checkout, "order-" + suffix
	}
	// A supplied target ID cannot override the actual owner-selected pin.
	insertOrder := "INSERT INTO " + prefix + ".orders(checkout_id,quote_version,quote_expires_at,agreement_version,cancellation_policy,quote_payload,quote_digest,stage_target_id) VALUES($1,1,statement_timestamp()+interval '1 minute',1,'OPERATIONS_ONLY',$2,$3,999999999)"
	create := func(n int, mode orders.FulfillmentMode) string {
		t.Helper()
		checkout, order := prepareCheckout(n, mode)
		exec(insertOrder, checkout, payload, digest)
		return order
	}
	assertPin := func(t *testing.T, order string, version int64, mode orders.FulfillmentMode, stage orders.Stage, want int64) time.Time {
		t.Helper()
		event := "SELECT stage_target_id,confirmed_at AS started FROM " + prefix + ".orders WHERE order_id=$1"
		args := []any{order}
		if version > 1 {
			event = "SELECT stage_target_id,occurred_at AS started FROM " + prefix + ".order_transitions WHERE order_id=$1 AND version=$2"
			args = append(args, version)
		}
		var got int64
		var correct bool
		var started time.Time
		err := db.QueryRowContext(ctx, "SELECT COALESCE(p.version,0),COALESCE(p.fulfillment_mode=$"+fmt.Sprint(len(args)+1)+" AND p.stage=$"+fmt.Sprint(len(args)+2)+" AND p.effective_at<=e.started,p.id IS NULL),e.started FROM ("+event+") e LEFT JOIN "+table+" p ON p.id=e.stage_target_id", append(args, mode, stage)...).Scan(&got, &correct, &started)
		if err != nil || got != want || !correct {
			t.Fatalf("pin %s/%d got %d correct %t want %d: %v", order, version, got, correct, want, err)
		}
		return started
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
		assertPin(t, old, 1, tc.mode, orders.Created, 0)
		read := func(stage orders.Stage, version int64, denyAt, status int) []byte {
			return stageTargetReadProof(t, db, schema, operator, tc.mode, stage, version, denyAt, status)
		}
		assertStageTargetProjection(t, read(orders.Created, 0, 0, 200), map[string]any{"fulfillmentMode": tc.mode, "stage": orders.Created, "version": 0})
		assertStageTargetProjection(t, read(orders.Created, 1, 0, 404), map[string]string{"error": "NOT_FOUND"})
		change := orders.StageTargetChange{Mode: tc.mode, Stage: orders.Created, OperationID: fmt.Sprintf("target-created-%d", i), TargetMinutes: 30, WarningMinutes: 10, Reason: "Reviewed synthetic target"}
		first := approve(change)
		assertStageTargetProjection(t, read(orders.Created, 0, 0, 200), first.Target)
		assertStageTargetProjection(t, read(orders.Created, 1, 0, 200), first.Target)
		for _, denied := range []int{1, 2, 3, 4} {
			assertStageTargetProjection(t, read(orders.Created, 0, denied, 403), map[string]string{"error": "FORBIDDEN"})
		}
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
		assertPin(t, mid, 1, tc.mode, orders.Created, 1)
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
		var latest orders.StageTarget
		if err := json.Unmarshal(read(orders.Created, 0, 0, 200), &latest); err != nil || latest.Version != 2 || latest.TargetMinutes != 40 || latest.WarningMinutes != 10 || latest.Mode != tc.mode || latest.Stage != orders.Created || latest.ApprovedBy != operator.Subject || latest.Reason != change.Reason || !latest.EffectiveAt.After(first.Target.EffectiveAt) {
			t.Fatalf("latest target %+v %v", latest, err)
		}
		assertStageTargetProjection(t, read(orders.Created, 2, 0, 200), latest)
		assertStageTargetProjection(t, read(orders.Created, 1, 0, 200), first.Target)
		assertStageTargetProjection(t, read(orders.Created, 3, 0, 404), map[string]string{"error": "NOT_FOUND"})
		newest := create(102+i*3, tc.mode)
		assertPin(t, newest, 1, tc.mode, orders.Created, 2)
		assertPin(t, old, 1, tc.mode, orders.Created, 0)
		assertPin(t, mid, 1, tc.mode, orders.Created, 1)
		for j, stage := range []orders.Stage{orders.MerchantAccepted, orders.Preparing, tc.ready} {
			c := orders.StageTargetChange{Mode: tc.mode, Stage: stage, OperationID: fmt.Sprintf("target-stage-%d-%d", i, j), TargetMinutes: 20, WarningMinutes: 5, Reason: "Reviewed stage"}
			if j == 1 {
				if _, err := record(operator, c, false); err != nil {
					t.Fatal(err)
				}
			}
			stageFirst := approve(c)
			assertStageTargetProjection(t, read(stage, 0, 0, 200), stageFirst.Target)
			advance(mid, int64(j+1), []orders.PreparationAction{orders.Accept, orders.StartPreparation, orders.MarkReady}[j])
			assertPin(t, mid, int64(j+2), tc.mode, stage, 1)
			c.ExpectedVersion = 1
			c.OperationID += "-next"
			c.TargetMinutes = 25
			stageLatest := approve(c)
			assertStageTargetProjection(t, read(stage, 0, 0, 200), stageLatest.Target)
			assertStageTargetProjection(t, read(stage, 1, 0, 200), stageFirst.Target)
			assertPin(t, mid, int64(j+2), tc.mode, stage, 1)
		}
		advance(newest, 1, orders.Accept)
		assertPin(t, newest, 2, tc.mode, orders.MerchantAccepted, 2)
	}

	// Force the loser to observe an uncommitted approval before the first
	// transaction completes. A same-scope retry waits on the scope lock;
	// a cross-scope operation collision waits on the unique operation receipt.
	for _, crossScope := range []bool{false, true} {
		change := orders.StageTargetChange{
			Mode: orders.BthwaniCaptain, Stage: orders.Created,
			OperationID:     fmt.Sprintf("target-inflight-%t", crossScope),
			ExpectedVersion: 2, TargetMinutes: 35, WarningMinutes: 8,
			Reason: "Concurrent synthetic approval",
		}
		if crossScope {
			change.ExpectedVersion = 3
		}
		contender := change
		if crossScope {
			contender.Mode = orders.PartnerCaptain
			contender.ExpectedVersion = 2
		}
		t.Run(fmt.Sprintf("InFlightOperationCrossScope=%t", crossScope), func(t *testing.T) {
			tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			var writerPID int
			if err = tx.QueryRowContext(ctx, "SELECT pg_backend_pid()").Scan(&writerPID); err != nil {
				t.Fatal(err)
			}
			first, err := orders.RecordStageTarget(ctx, tx, schema, operator, change)
			if err != nil || first.Replay || first.Target.Version != change.ExpectedVersion+1 {
				t.Fatalf("first approval %+v %v", first, err)
			}
			type outcome struct {
				receipt orders.StageTargetReceipt
				err     error
			}
			ready := make(chan int, 1)
			done := make(chan outcome, 1)
			go func() {
				other, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
				if err != nil {
					done <- outcome{err: err}
					return
				}
				defer other.Rollback()
				var pid int
				if err = other.QueryRowContext(ctx, "SELECT pg_backend_pid()").Scan(&pid); err != nil {
					done <- outcome{err: err}
					return
				}
				ready <- pid
				receipt, err := orders.RecordStageTarget(ctx, other, schema, operator, contender)
				if err == nil {
					err = other.Commit()
				}
				done <- outcome{receipt, err}
			}()
			var contenderPID int
			select {
			case contenderPID = <-ready:
			case got := <-done:
				t.Fatalf("contender failed before lock: %+v", got)
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			waitStageTargetLock(t, ctx, db, writerPID, contenderPID, done)
			if err = tx.Commit(); err != nil {
				t.Fatal(err)
			}
			select {
			case got := <-done:
				if crossScope {
					if !errors.Is(got.err, orders.ErrOperationConflict) {
						t.Fatalf("cross-scope operation collision: %+v", got)
					}
				} else if got.err != nil || !got.receipt.Replay || got.receipt.Target != first.Target {
					t.Fatalf("in-flight retry receipt: %+v", got)
				}
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			assertStageTargetProjection(t, stageTargetReadProof(t, db, schema, operator, change.Mode, change.Stage, 0, 0, 200), first.Target)
			var rows, otherVersion int64
			if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+table+" WHERE operation_id=$1", change.OperationID).Scan(&rows); err != nil || rows != 1 {
				t.Fatalf("operation receipt count %d %v", rows, err)
			}
			if err = db.QueryRowContext(ctx, "SELECT max(version) FROM "+table+" WHERE fulfillment_mode=$1 AND stage=$2", orders.PartnerCaptain, orders.Created).Scan(&otherVersion); err != nil || otherVersion != 2 {
				t.Fatalf("unrelated scope changed: %d %v", otherVersion, err)
			}
		})
	}

	// Verify the event's actual server-side statement time, not the order in
	// which competing transactions commit. Approval, stage entry and rollback
	// all use the same owner lock, across every admitted mode and milestone.
	serial := 1000000
	for _, mode := range []orders.FulfillmentMode{orders.BthwaniCaptain, orders.PartnerCaptain, orders.CustomerPickup} {
		ready := map[orders.FulfillmentMode]orders.Stage{
			orders.BthwaniCaptain: orders.ReadyForDispatch,
			orders.PartnerCaptain: orders.ReadyForStoreCaptain,
			orders.CustomerPickup: orders.ReadyForCustomerPickup,
		}[mode]
		for index, stage := range []orders.Stage{orders.Created, orders.MerchantAccepted, orders.Preparing, ready} {
			prior := int64(2)
			if mode == orders.BthwaniCaptain && stage == orders.Created {
				prior = 4
			}
			for _, ordering := range []string{"approval-before-entry", "approval-after-entry", "approval-rolled-back"} {
				serial++
				var checkout, order string
				if index == 0 {
					checkout, order = prepareCheckout(serial, mode)
				} else {
					order = create(serial, mode)
					for previous := 1; previous < index; previous++ {
						advance(order, int64(previous), []orders.PreparationAction{orders.Accept, orders.StartPreparation}[previous-1])
					}
				}
				t.Run(fmt.Sprintf("StageEntry/%s/%s/%s", mode, stage, ordering), func(t *testing.T) {
					raceCtx, cancel := context.WithCancel(ctx)
					writer, err := db.BeginTx(raceCtx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
					if err != nil {
						cancel()
						t.Fatal(err)
					}
					defer writer.Rollback()
					defer cancel()
					var writerPID int
					if err = writer.QueryRowContext(raceCtx, "SELECT pg_backend_pid()").Scan(&writerPID); err != nil {
						t.Fatal(err)
					}
					if _, err = writer.ExecContext(raceCtx, "SELECT "+prefix+".lock_order_stage_target($1,$2)", mode, stage); err != nil {
						t.Fatal(err)
					}
					change := orders.StageTargetChange{
						Mode: mode, Stage: stage, OperationID: fmt.Sprintf("target-entry-%d", serial),
						ExpectedVersion: prior, TargetMinutes: 31, WarningMinutes: 7,
						Reason: "Concurrent stage-entry approval",
					}
					var approval orders.StageTargetReceipt
					approveInFlight := func() {
						t.Helper()
						approval, err = orders.RecordStageTarget(raceCtx, writer, schema, operator, change)
						if err != nil || approval.Replay || approval.Target.Version != prior+1 {
							t.Fatalf("in-flight approval %+v: %v", approval, err)
						}
					}
					if ordering != "approval-after-entry" {
						approveInFlight()
					}
					waiter, err := db.BeginTx(raceCtx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
					if err != nil {
						t.Fatal(err)
					}
					defer waiter.Rollback()
					defer cancel()
					var waiterPID int
					if err = waiter.QueryRowContext(raceCtx, "SELECT pg_backend_pid()").Scan(&waiterPID); err != nil {
						t.Fatal(err)
					}
					done := make(chan error, 1)
					go func() {
						var err error
						if index == 0 {
							_, err = waiter.ExecContext(raceCtx, insertOrder, checkout, payload, digest)
						} else {
							action := []orders.PreparationAction{orders.Accept, orders.StartPreparation, orders.MarkReady}[index-1]
							var receipt orders.PreparationReceipt
							receipt, err = orders.RecordPreparation(raceCtx, waiter, schema, order, "store-a", fmt.Sprintf("stage-entry-%d", serial), merchant, int64(index), action, orders.AdjustmentsResolved)
							if err == nil && (receipt.Replay || receipt.Progress.Version != int64(index+1) || receipt.Progress.Stage != stage) {
								err = fmt.Errorf("unexpected stage entry receipt %+v", receipt)
							}
						}
						if err == nil {
							err = waiter.Commit()
						}
						done <- err
					}()
					waitStageTargetLock(t, raceCtx, db, writerPID, waiterPID, done)
					if ordering == "approval-after-entry" {
						approveInFlight()
					}
					want := prior
					if ordering == "approval-rolled-back" {
						err = writer.Rollback()
					} else {
						err = writer.Commit()
						if ordering == "approval-before-entry" {
							want++
						}
					}
					if err != nil {
						t.Fatal(err)
					}
					select {
					case err = <-done:
						if err != nil {
							t.Fatal(err)
						}
					case <-raceCtx.Done():
						t.Fatal(raceCtx.Err())
					}
					started := assertPin(t, order, int64(index+1), mode, stage, want)
					if (ordering == "approval-after-entry") != started.Before(approval.Target.EffectiveAt) {
						t.Fatalf("actual stage time %s inconsistent with approval time %s", started, approval.Target.EffectiveAt)
					}
					if ordering == "approval-rolled-back" {
						var count, current int64
						if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+table+" WHERE operation_id=$1", change.OperationID).Scan(&count); err != nil || count != 0 {
							t.Fatalf("rolled-back approval count=%d: %v", count, err)
						}
						if err = db.QueryRowContext(ctx, "SELECT max(version) FROM "+table+" WHERE fulfillment_mode=$1 AND stage=$2", mode, stage).Scan(&current); err != nil || current != prior {
							t.Fatalf("rolled-back version=%d: %v", current, err)
						}
					} else {
						assertStageTargetProjection(t, stageTargetReadProof(t, db, schema, operator, mode, stage, 0, 0, 200), approval.Target)
						prior++
					}
				})
			}
		}
	}

	var count int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&count); err != nil || count != 50 {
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
	t.Run("ApprovalHTTP", func(t *testing.T) {
		const path = "/v1/operators/order-stage-targets/CUSTOMER_PICKUP/CREATED"
		var expected int64
		if err := db.QueryRowContext(ctx, "SELECT max(version) FROM "+table+" WHERE fulfillment_mode='CUSTOMER_PICKUP' AND stage='CREATED'").Scan(&expected); err != nil {
			t.Fatal(err)
		}
		before := create(9901, orders.CustomerPickup)
		assertPin(t, before, 1, orders.CustomerPickup, orders.Created, expected)
		call := func(operation string, version int64, minutes, denyAt, wantStatus int) []byte {
			t.Helper()
			checks := 0
			identity, token := orderReadProof(t, func() (identityaccess.VerifiedActor, error) {
				checks++
				if checks == denyAt {
					return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
				}
				return operator, nil
			}, "approveOrderStageTarget", true)
			const origin = "http://localhost:13000"
			mux := http.NewServeMux()
			mux.Handle("PATCH "+orders.StageTargetPath, orders.NewStageTargetApprovalHandler(db, schema, identity))
			body := fmt.Sprintf(`{"operationId":%q,"expectedVersion":%d,"targetMinutes":%d,"warningMinutes":0,"reason":"Approval transport proof"}`, operation, version, minutes)
			request := httptest.NewRequest(http.MethodPatch, path, strings.NewReader(body))
			request.Header.Set("Authorization", "Bearer "+token)
			request.Header.Set("Origin", origin)
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			browseraccess.Private(mux, map[string]bool{origin: true}).ServeHTTP(response, request)
			if response.Code != wantStatus || response.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("approval status %d want %d: %s", response.Code, wantStatus, response.Body.String())
			}
			return response.Body.Bytes()
		}
		read := func(raw []byte) orders.StageTargetReceipt {
			t.Helper()
			var receipt orders.StageTargetReceipt
			if err := json.Unmarshal(raw, &receipt); err != nil {
				t.Fatal(err)
			}
			return receipt
		}
		const operation = "target-http-owner-proof"
		call(operation, expected, 16, 1, 403)
		call(operation, expected, 16, 2, 403)
		var count int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+table+" WHERE operation_id=$1", operation).Scan(&count); err != nil || count != 0 {
			t.Fatalf("withdrawn authority wrote %d rows: %v", count, err)
		}
		first := read(call(operation, expected, 16, 0, 200))
		if first.Replay || first.Target.Version != expected+1 || first.Target.ApprovedBy != operator.Subject || first.Target.TargetMinutes != 16 {
			t.Fatalf("first approval %+v", first)
		}
		call("target-http-stale-proof", expected, 17, 0, 409)
		call(operation, expected, 17, 0, 409)
		later := create(9902, orders.CustomerPickup)
		assertPin(t, later, 1, orders.CustomerPickup, orders.Created, expected+1)
		second := read(call("target-http-next-proof", expected+1, 18, 0, 200))
		if second.Replay || second.Target.Version != expected+2 {
			t.Fatalf("second approval %+v", second)
		}
		replay := read(call(operation, expected, 16, 0, 200))
		if !replay.Replay || !reflect.DeepEqual(replay.Target, first.Target) {
			t.Fatalf("replayed approval %+v", replay)
		}
		assertPin(t, before, 1, orders.CustomerPickup, orders.Created, expected)
		assertPin(t, later, 1, orders.CustomerPickup, orders.Created, expected+1)
		assertPin(t, create(9903, orders.CustomerPickup), 1, orders.CustomerPickup, orders.Created, expected+2)
	})
}
