package main

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/lib/pq"
)

// Existing isolated owner fixture only; no Order, customer charge or consent
// is manufactured by this reservation test.
func verifyOrderFundingReservations(t *testing.T, ctx context.Context, owner, reader *sql.DB) {
	t.Helper()
	const reserve = "SELECT wlt.allocate_order_payment($1,$2,$3,$4,$5,$6,$7)"
	const release = "SELECT wlt.release_order_payment($1,$2,$3,$4)"
	digest := strings.Repeat("a", 64)
	run := func(db *sql.DB, key, actor, method string, total, amount int64) (string, error) {
		var state string
		err := db.QueryRowContext(ctx, reserve, key, actor, "store-a", digest, method, total, amount).Scan(&state)
		return state, err
	}
	unlock := func(key, actor, op, reason string) (string, error) {
		var state string
		err := owner.QueryRowContext(ctx, release, key, actor, op, reason).Scan(&state)
		return state, err
	}
	balance := func(actor string, expected string) {
		t.Helper()
		var available string
		if err := owner.QueryRowContext(ctx, "SELECT wlt.available_order_wallet_yer($1)::text", actor).Scan(&available); err != nil || available != expected {
			t.Fatalf("available %s: got %s want %s: %v", actor, available, expected, err)
		}
	}
	balance("wallet-two", "41")
	balance("wallet-empty", "0")
	// COD requires no wallet funding, but owns the same immutable checkout identity.
	if state, err := run(owner, "checkout-cash-only", "wallet-empty", "COD", 90, 0); err != nil || state != "ALLOCATED" {
		t.Fatalf("COD allocation: %s %v", state, err)
	}
	balance("wallet-empty", "0")
	if state, err := run(owner, "checkout-cash-only", "wallet-empty", "COD", 90, 0); err != nil || state != "REPLAYED" {
		t.Fatalf("COD replay: %s %v", state, err)
	}
	_, conflict := run(owner, "checkout-cash-only", "wallet-empty", "MIXED", 90, 1)
	assertSQLState(t, conflict, "23505")
	_, conflict = run(owner, "checkout-cash-only", "wallet-one", "COD", 90, 0)
	assertSQLState(t, conflict, "23505")
	_, conflict = run(owner, "checkout-cash-only", "wallet-empty", "COD", 91, 0)
	assertSQLState(t, conflict, "23505")
	_, conflict = unlock("checkout-cash-only", "wallet-two", "release-cash-only", "synthetic cancellation")
	assertSQLState(t, conflict, "23514")
	if state, err := unlock("checkout-cash-only", "wallet-empty", "release-cash-only", "synthetic cancellation"); err != nil || state != "RELEASED" {
		t.Fatalf("COD cancellation: %s %v", state, err)
	}
	if state, err := run(owner, "checkout-cash-only", "wallet-empty", "COD", 90, 0); err != nil || state != "RELEASED" {
		t.Fatalf("cancelled COD resurrected: %s %v", state, err)
	}
	balance("wallet-empty", "0")
	balance("wallet-two", "41")
	if _, err := run(reader, "checkout-denied", "wallet-two", "WALLET", 1, 1); err == nil {
		t.Fatal("reader can reserve")
	} else {
		assertSQLState(t, err, "42501")
	}
	for _, bad := range []struct {
		method        string
		total, amount int64
	}{{"COD", 10, 1}, {"COD", 10, -1}, {"COD", 0, 0}, {"WALLET", 10, 9}, {"MIXED", 10, 10}, {"MIXED", 10, 0}, {"WALLET", 0, 0}, {"MIXED", -1, 1}} {
		_, err := run(owner, "checkout-invalid", "wallet-two", bad.method, bad.total, bad.amount)
		assertSQLState(t, err, "23514")
	}
	if _, err := run(owner, "checkout-no-funds", "wallet-two", "WALLET", 42, 42); err == nil {
		t.Fatal("over-reservation")
	} else {
		assertSQLState(t, err, "23514")
	}
	// Two distinct checkout keys competing for 41 YER cannot both reserve 30.
	type outcome struct {
		key, state string
		err        error
	}
	results := make(chan outcome, 2)
	var wg sync.WaitGroup
	for _, key := range []string{"checkout-race-a", "checkout-race-b"} {
		wg.Add(1)
		go func(key string) {
			defer wg.Done()
			state, err := run(owner, key, "wallet-two", "MIXED", 45, 30)
			results <- outcome{key, state, err}
		}(key)
	}
	wg.Wait()
	close(results)
	winner := ""
	for result := range results {
		if result.err == nil && result.state == "ALLOCATED" {
			if winner != "" {
				t.Fatal("two winning holds")
			}
			winner = result.key
			continue
		}
		var pqErr *pq.Error
		if !errors.As(result.err, &pqErr) || string(pqErr.Code) != "23514" {
			t.Fatalf("unexpected competing result %+v", result)
		}
	}
	if winner == "" {
		t.Fatal("no winning hold")
	}
	balance("wallet-two", "11")
	if state, err := run(owner, winner, "wallet-two", "MIXED", 45, 30); err != nil || state != "REPLAYED" {
		t.Fatalf("replay %s %v", state, err)
	}
	_, err := run(owner, winner, "wallet-one", "MIXED", 45, 30)
	assertSQLState(t, err, "23505")
	_, err = run(owner, winner, "wallet-two", "MIXED", 45, 29)
	assertSQLState(t, err, "23505")
	_, err = unlock(winner, "wallet-one", "release-wrong-actor", "synthetic reason")
	assertSQLState(t, err, "23514")
	if state, err := unlock(winner, "wallet-two", "release-winner-001", "synthetic reason"); err != nil || state != "RELEASED" {
		t.Fatalf("release %s %v", state, err)
	}
	if state, err := unlock(winner, "wallet-two", "release-winner-001", "synthetic reason"); err != nil || state != "REPLAYED" {
		t.Fatalf("release replay %s %v", state, err)
	}
	_, err = unlock(winner, "wallet-two", "release-winner-002", "different reason")
	assertSQLState(t, err, "23505")
	if state, err := run(owner, winner, "wallet-two", "MIXED", 45, 30); err != nil || state != "RELEASED" {
		t.Fatalf("released checkout resurrected: %s %v", state, err)
	}
	balance("wallet-two", "41")
	if state, err := run(owner, "checkout-exact-big", "wallet-one", "WALLET", 9007199254740993, 9007199254740993); err != nil || state != "ALLOCATED" {
		t.Fatalf("exact integer %s %v", state, err)
	}
	balance("wallet-one", "0")
	if _, err := unlock("checkout-exact-big", "wallet-one", "release-big-001", "synthetic reason"); err != nil {
		t.Fatal(err)
	}
	balance("wallet-one", "9007199254740993")
	var cash, wallet, total int64
	if err := owner.QueryRowContext(ctx, "SELECT cash_yer,wallet_yer,total_yer FROM wlt.order_payment_allocations WHERE checkout_id=$1", "checkout-cash-only").Scan(&cash, &wallet, &total); err != nil || cash != 90 || wallet != 0 || total != 90 {
		t.Fatalf("COD durable allocation %d %d %d %v", cash, wallet, total, err)
	}
	if err := owner.QueryRowContext(ctx, "SELECT cash_yer,wallet_yer,total_yer FROM wlt.order_payment_allocations WHERE checkout_id=$1", winner).Scan(&cash, &wallet, &total); err != nil || cash != 15 || wallet != 30 || total != 45 {
		t.Fatalf("mixed durable allocation %d %d %d %v", cash, wallet, total, err)
	}
	for _, q := range []string{"UPDATE wlt.order_payment_allocations SET wallet_yer=1", "DELETE FROM wlt.order_payment_releases", "TRUNCATE wlt.order_payment_allocations CASCADE"} {
		_, err = owner.ExecContext(ctx, q)
		assertSQLState(t, err, "23514")
	}
	_, err = reader.ExecContext(ctx, "SELECT * FROM wlt.order_payment_allocations")
	assertSQLState(t, err, "42501")
	var count, open int
	err = owner.QueryRowContext(ctx, `SELECT count(*),count(*) FILTER(WHERE r.checkout_id IS NULL) FROM wlt.order_payment_allocations h LEFT JOIN wlt.order_payment_releases r USING(checkout_id)`).Scan(&count, &open)
	if err != nil || count != 3 || open != 0 {
		t.Fatalf("durable holds %d open %d %v", count, open, err)
	}
	t.Log("WLT_ORDER_PAYMENT_ALLOCATION_PASS cod=true wallet=true mixed=true single_winner=true exact_yer=true replay=true release=true no_charge=true")
}

func verifySharedCustomerWalletHolds(t *testing.T, ctx context.Context, owner, runtime *sql.DB) {
	const record = "SELECT wlt.record_customer_manual_withdrawal_event($1,$2,$3,$4,900,$5,$6,'Synthetic fixture')"
	assertEvent := func(t *testing.T, actor, withdrawal, stage, operation, operator, want string) {
		t.Helper()
		var state string
		if err := runtime.QueryRowContext(ctx, record, withdrawal, stage, operation, actor, operator, nil).Scan(&state); err != nil || state != want {
			t.Fatalf("%s for %s: result=%q err=%v", stage, withdrawal, state, err)
		}
	}
	for _, name := range []string{"hold-vs-hold", "hold-vs-checkout"} {
		t.Run(name, func(t *testing.T) {
			funding, actor := name+"-funding", name+"-customer"
			executeFixture(t, ctx, owner, fundingIntentFixture, funding, actor, "PROVIDER", "sandbox", funding, int64(1000))
			executeFixture(t, ctx, owner, `INSERT INTO wlt.wallet_funding_journal
				(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,currency)
				VALUES ($1,$2,'customer','sandbox',$1,1000,0,'YER')`, funding, actor)
			first, second := name+"-first", name+"-second"
			assertEvent(t, actor, first, "REQUESTED", first+"-request", "request-operator", "RECORDED")
			assertEvent(t, actor, second, "REQUESTED", second+"-request", "request-operator", "RECORDED")

			start := make(chan struct{})
			outcomes := make(chan error, 2)
			approve := func(withdrawal string) {
				<-start
				var state string
				outcomes <- runtime.QueryRowContext(ctx, record, withdrawal, "APPROVED_HELD", withdrawal+"-approve", actor, "approve-operator", nil).Scan(&state)
			}
			wins := 0
			if name == "hold-vs-checkout" {
				tx, err := runtime.BeginTx(ctx, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback()
				var state string
				if err = tx.QueryRowContext(ctx, record, first, "APPROVED_HELD", first+"-approve", actor, "approve-operator", nil).Scan(&state); err != nil || state != "RECORDED" {
					t.Fatalf("initial hold state=%q err=%v", state, err)
				}
				checkout := blockedWalletOperation(t, ctx, owner, tx, "wlt.allocate_order_payment", func(operationCtx context.Context) error {
					var state string
					return owner.QueryRowContext(operationCtx, "SELECT wlt.allocate_order_payment($1,$2,'store-a',$3,'WALLET',900,900)", second+"-checkout", actor, strings.Repeat("a", 64)).Scan(&state)
				})
				if err = tx.Commit(); err != nil {
					t.Fatal(err)
				}
				assertSQLState(t, <-checkout, "23514")
				wins = 1
			} else {
				go approve(first)
				go approve(second)
				close(start)
				for range 2 {
					if err := <-outcomes; err == nil {
						wins++
					} else {
						assertSQLState(t, err, "23514")
					}
				}
			}
			var posted, available int64
			if err := runtime.QueryRowContext(ctx, "SELECT balance_yer,available_yer FROM wlt.customer_wallet_availability WHERE actor_id=$1", actor).Scan(&posted, &available); err != nil || wins != 1 || posted != 1000 || available != 100 {
				t.Fatalf("shared wallet wins=%d posted=%d available=%d: %v", wins, posted, available, err)
			}
			_, err := owner.ExecContext(ctx, `INSERT INTO wlt.wallet_funding_journal
				(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,currency,reverses_funding_id)
				VALUES ($1,$2,'customer','sandbox-reversal',$3,1000,0,'YER',$3)`, name+"-reversal", actor, funding)
			assertSQLState(t, err, "23514")
			if name == "hold-vs-hold" {
				var held string
				if err = runtime.QueryRowContext(ctx, "SELECT withdrawal_id FROM wlt.customer_manual_withdrawal_status WHERE customer_actor_id=$1 AND current_stage='APPROVED_HELD'", actor).Scan(&held); err != nil {
					t.Fatal(err)
				}
				assertEvent(t, actor, held, "APPROVED_HELD", held+"-approve", "approve-operator", "REPLAYED")
				_, err = runtime.ExecContext(ctx, record, held, "REJECTED", held+"-reject", actor, "other-operator", nil)
				assertSQLState(t, err, "23514")
				_, err = runtime.ExecContext(ctx, record, held, "RECONCILED_COMPLETED", held+"-complete", actor, "other-operator", "unchecked-statement")
				assertSQLState(t, err, "23514")

				// Self-reconciliation by requester or approver must fail closed.
				const reconcile = "SELECT wlt.reconcile_customer_manual_withdrawal($1,$2,$3,900,$4,'dest-verified-01','rcpt-tx-0001','stmt-row-0001','Matched statement')"
				_, err = runtime.ExecContext(ctx, reconcile, held, held+"-self-req", actor, "request-operator")
				assertSQLState(t, err, "23514")
				_, err = runtime.ExecContext(ctx, reconcile, held, held+"-self-app", actor, "approve-operator")
				assertSQLState(t, err, "23514")

				// Independent reconciliation settles hold and posts balanced debit with zero spendable bounce.
				var recState string
				if err = runtime.QueryRowContext(ctx, reconcile, held, held+"-reconcile", actor, "reconcile-operator").Scan(&recState); err != nil || recState != "RECONCILED" {
					t.Fatalf("reconcile held withdrawal: state=%q err=%v", recState, err)
				}
				if err = runtime.QueryRowContext(ctx, reconcile, held, held+"-reconcile", actor, "reconcile-operator").Scan(&recState); err != nil || recState != "REPLAYED" {
					t.Fatalf("reconcile replay: state=%q err=%v", recState, err)
				}
				var afterPosted, afterAvailable, ledgerNet int64
				if err = runtime.QueryRowContext(ctx, "SELECT balance_yer,available_yer FROM wlt.customer_wallet_availability WHERE actor_id=$1", actor).Scan(&afterPosted, &afterAvailable); err != nil || afterPosted != 100 || afterAvailable != 100 {
					t.Fatalf("post-reconcile balance=%d available=%d err=%v", afterPosted, afterAvailable, err)
				}
				if err = owner.QueryRowContext(ctx, "SELECT sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END) FROM wlt.wallet_ledger_entries").Scan(&ledgerNet); err != nil || ledgerNet != 0 {
					t.Fatalf("ledger conservation net=%d err=%v", ledgerNet, err)
				}
			} else if name == "hold-vs-checkout" {
				// Independent release of a held withdrawal restores exact available balance.
				var relState string
				if err = runtime.QueryRowContext(ctx, "SELECT wlt.release_held_customer_manual_withdrawal($1,$2,$3,'release-operator','ev-not-sent-01','Transfer confirmed not executed')", first, first+"-release", actor).Scan(&relState); err != nil || relState != "RELEASED" {
					t.Fatalf("release held withdrawal: state=%q err=%v", relState, err)
				}
				var afterPosted, afterAvailable int64
				if err = runtime.QueryRowContext(ctx, "SELECT balance_yer,available_yer FROM wlt.customer_wallet_availability WHERE actor_id=$1", actor).Scan(&afterPosted, &afterAvailable); err != nil || afterPosted != 1000 || afterAvailable != 1000 {
					t.Fatalf("post-release balance=%d available=%d err=%v", afterPosted, afterAvailable, err)
				}
			}
		})
	}
}
