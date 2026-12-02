package main

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lib/pq"
)

// These are synthetic owner fixtures, not actual Merchant consent or Finance approval.
func verifyCommercialAgreementProposals(t *testing.T, ctx context.Context, owner, reader, executor *sql.DB) {
	t.Helper()
	const appendProposal = `SELECT version,replay FROM wlt.append_commercial_agreement_proposal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`
	effective := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	args := []any{"store-a", int64(0), "proposal-op-0001", "MARKETPLACE", "COMMISSION", "PLATFORM_MANAGED", int64(375), nil, nil, pq.Array([]string{"BTHWANI_CAPTAIN", "CUSTOMER_PICKUP"}), effective, "synthetic-operator", "synthetic proposal"}
	run := func(db *sql.DB, a []any) (int64, bool, error) {
		var version int64
		var replay bool
		err := db.QueryRowContext(ctx, appendProposal, a...).Scan(&version, &replay)
		return version, replay, err
	}
	with := func(base []any, index int, value any) []any {
		a := append([]any(nil), base...)
		a[index] = value
		return a
	}
	// The durable proposal command must accept precisely the same UTC
	// instants as the HTTP contract. Use the actual command role and
	// reader projection; roll back every synthetic proposal.
	t.Run("exact effective instant domain", func(t *testing.T) {
		for _, tc := range []struct {
			name, stamp string
			valid       bool
		}{
			{"normal microsecond", "2027-01-01 00:00:00.123456+00", true},
			{"earliest valid", "0001-01-01 00:00:00.000001+00", true},
			{"latest valid", "9999-12-31 23:59:59.999999+00", true},
			{"zero instant", "0001-01-01 00:00:00+00", false},
			{"BC", "0001-12-31 23:59:59+00 BC", false},
			{"year 10000", "10000-01-01 00:00:00+00", false},
			{"infinity", "infinity", false},
			{"negative infinity", "-infinity", false},
		} {
			t.Run(tc.name, func(t *testing.T) {
				tx, err := executor.BeginTx(ctx, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback()
				a := with(with(with(args, 0, "instant-proof-store"), 2, "instant-proof-proposal"), 10, tc.stamp)
				var version int64
				var replay bool
				err = tx.QueryRowContext(ctx, appendProposal, a...).Scan(&version, &replay)
				if !tc.valid {
					assertSQLState(t, err, "23514")
					return
				}
				if err != nil || version != 1 || replay {
					t.Fatalf("proposal instant: %d %t %v", version, replay, err)
				}
				var exact bool
				err = tx.QueryRowContext(ctx, "SELECT proposed_effective_at=$1::timestamptz FROM wlt.latest_commercial_agreement_reviews WHERE store_id='instant-proof-store'", tc.stamp).Scan(&exact)
				if err != nil || !exact {
					t.Fatalf("projection changed the instant: %t %v", exact, err)
				}
				err = tx.QueryRowContext(ctx, appendProposal, a...).Scan(&version, &replay)
				if err != nil || version != 1 || !replay {
					t.Fatalf("proposal instant replay: %d %t %v", version, replay, err)
				}
			})
		}
		var retained int
		if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.store_commercial_agreement_proposals WHERE store_id='instant-proof-store'").Scan(&retained); err != nil || retained != 0 {
			t.Fatalf("instant fixture survived rollback: %d %v", retained, err)
		}
	})
	// Proposal and decision commands share exactly one durable reason domain.
	// Test both commands independently so a rejected proposal cannot mask a
	// wrongly accepted decision. Valid reasons must replay without rewriting.
	t.Run("exact agreement reason domain", func(t *testing.T) {
		cases := []struct {
			name, reason string
			valid        bool
		}{
			{"Arabic interior spaces", "\u062A\u0645 \u0627\u0644\u0642\u0628\u0648\u0644", true},
			{"interior NBSP", "a\u00a0b", true},
			{"300 scalars", strings.Repeat("\U0001f600", 300), true},
			{"301 scalars", strings.Repeat("\u0627", 301), false},
			{"empty", "", false},
			{"leading ASCII", " a", false},
			{"trailing NBSP", "a\u00a0", false},
			{"leading narrow NBSP", "\u202fa", false},
			{"leading em space", "\u2003a", false},
			{"trailing ideographic space", "a\u3000", false},
			{"interior C0", "a\u001fb", false},
			{"interior C1", "a\u0085b", false},
			{"interior DEL", "a\u007fb", false},
		}
		const decision = "SELECT wlt.record_commercial_agreement_decision($1,1,$2,$3,'ACCEPTED','reason-proof-merchant',$4)"
		for _, tc := range cases {
			t.Run(tc.name+"/proposal", func(t *testing.T) {
				tx, err := executor.BeginTx(ctx, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback()
				a := with(with(with(args, 0, "reason-proof-store"), 2, "reason-proof-proposal"), 12, tc.reason)
				var version int64
				var replay bool
				err = tx.QueryRowContext(ctx, appendProposal, a...).Scan(&version, &replay)
				if !tc.valid {
					assertSQLState(t, err, "23514")
					return
				}
				if err != nil || version != 1 || replay {
					t.Fatalf("proposal: %d %t %v", version, replay, err)
				}
				err = tx.QueryRowContext(ctx, appendProposal, a...).Scan(&version, &replay)
				if err != nil || version != 1 || !replay {
					t.Fatalf("proposal replay: %d %t %v", version, replay, err)
				}
			})
			t.Run(tc.name+"/decision", func(t *testing.T) {
				tx, err := executor.BeginTx(ctx, nil)
				if err != nil {
					t.Fatal(err)
				}
				defer tx.Rollback()
				a := with(with(args, 0, "reason-proof-store"), 2, "reason-proof-proposal")
				var version int64
				var replay bool
				if err = tx.QueryRowContext(ctx, appendProposal, a...).Scan(&version, &replay); err != nil || version != 1 || replay {
					t.Fatalf("decision prerequisite: %d %t %v", version, replay, err)
				}
				var state string
				err = tx.QueryRowContext(ctx, decision, "reason-proof-store", "reason-proof-proposal", "reason-proof-decision", tc.reason).Scan(&state)
				if !tc.valid {
					assertSQLState(t, err, "23514")
					return
				}
				if err != nil || state != "RECORDED" {
					t.Fatalf("decision: %s %v", state, err)
				}
				err = tx.QueryRowContext(ctx, decision, "reason-proof-store", "reason-proof-proposal", "reason-proof-decision", tc.reason).Scan(&state)
				if err != nil || state != "REPLAYED" {
					t.Fatalf("decision replay: %s %v", state, err)
				}
			})
		}
		var proposals, decisions int
		err := owner.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM wlt.store_commercial_agreement_proposals WHERE store_id='reason-proof-store'), (SELECT count(*) FROM wlt.store_commercial_agreement_decisions WHERE store_id='reason-proof-store')").Scan(&proposals, &decisions)
		if err != nil || proposals != 0 || decisions != 0 {
			t.Fatalf("reason fixture survived rollback: %d/%d %v", proposals, decisions, err)
		}
	})
	v, replay, err := run(executor, args)
	if err != nil || v != 1 || replay {
		t.Fatalf("create proposal: %d %v %v", v, replay, err)
	}
	v, replay, err = run(executor, args)
	if err != nil || v != 1 || !replay {
		t.Fatalf("replay: %d %v %v", v, replay, err)
	}
	_, _, err = run(executor, with(args, 6, int64(400)))
	assertSQLState(t, err, "23505")
	_, _, err = run(executor, with(args, 0, "store-b"))
	assertSQLState(t, err, "23505")
	_, _, err = run(executor, with(args, 2, "proposal-op-stale"))
	assertSQLState(t, err, "40001")
	for _, bad := range [][]any{
		with(with(args, 2, "proposal-op-invalid-01"), 3, "UNKNOWN"),
		with(with(args, 2, "proposal-op-invalid-02"), 4, "HYBRID"),
		with(with(args, 2, "proposal-op-invalid-03"), 5, "OTHER"),
		with(with(args, 2, "proposal-op-invalid-04"), 6, int64(10001)),
		with(with(args, 2, "proposal-op-invalid-05"), 7, int64(1)),
		with(with(args, 2, "proposal-op-invalid-06"), 9, pq.Array([]string{"CUSTOMER_PICKUP", "CUSTOMER_PICKUP"})),
		with(with(args, 2, "proposal-op-invalid-07"), 9, pq.Array([]string{"UNKNOWN"})),
	} {
		bad[1] = int64(1)
		_, _, err = run(executor, bad)
		assertSQLState(t, err, "23514")
	}
	subscription := []any{"store-b", int64(0), "proposal-op-0002", "DIRECT", "SUBSCRIPTION", "STORE_MANAGED", nil, int64(9007199254740993), int64(30), pq.Array([]string{"CUSTOMER_PICKUP"}), effective, "synthetic-operator", "synthetic terms"}
	v, replay, err = run(executor, subscription)
	if err != nil || v != 1 || replay {
		t.Fatalf("subscription proposal: %d %v %v", v, replay, err)
	}
	var amount string
	if err = owner.QueryRowContext(ctx, "SELECT subscription_amount_yer::text FROM wlt.store_commercial_agreement_proposals WHERE store_id='store-b' AND version=1").Scan(&amount); err != nil || amount != "9007199254740993" {
		t.Fatalf("exact amount: %s %v", amount, err)
	}
	next := with(with(args, 1, int64(1)), 6, int64(425))
	results := make(chan error, 2)
	var wg sync.WaitGroup
	for _, id := range []string{"proposal-op-race-a", "proposal-op-race-b"} {
		a := with(next, 2, id)
		wg.Add(1)
		go func() { defer wg.Done(); _, _, err := run(executor, a); results <- err }()
	}
	wg.Wait()
	close(results)
	winners, conflicts := 0, 0
	for e := range results {
		if e == nil {
			winners++
			continue
		}
		var pqErr *pq.Error
		if errors.As(e, &pqErr) && string(pqErr.Code) == "40001" {
			conflicts++
		} else {
			t.Fatal(e)
		}
	}
	if winners != 1 || conflicts != 1 {
		t.Fatalf("version race winners=%d conflicts=%d", winners, conflicts)
	}
	v, replay, err = run(executor, args)
	if err != nil || v != 1 || !replay {
		t.Fatalf("old retry after successor: %d %v %v", v, replay, err)
	}
	var count, firstRate, lastRate int
	err = owner.QueryRowContext(ctx, `SELECT count(*),min(commission_basis_points),max(commission_basis_points) FROM wlt.store_commercial_agreement_proposals WHERE store_id='store-a'`).Scan(&count, &firstRate, &lastRate)
	if err != nil || count != 2 || firstRate != 375 || lastRate != 425 {
		t.Fatalf("history: %d %d %d %v", count, firstRate, lastRate, err)
	}
	for _, statement := range []string{
		"UPDATE wlt.store_commercial_agreement_proposals SET commission_basis_points=1 WHERE store_id='store-a'",
		"DELETE FROM wlt.store_commercial_agreement_proposals WHERE store_id='store-a'",
		"TRUNCATE wlt.store_commercial_agreement_proposals CASCADE",
	} {
		_, err = owner.ExecContext(ctx, statement)
		assertSQLState(t, err, "23514")
	}
	_, err = reader.ExecContext(ctx, "SELECT * FROM wlt.store_commercial_agreement_proposals")
	assertSQLState(t, err, "42501")
	withoutRuntimeExecute(t, ctx, owner, "wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)", func() {
		_, _, err := run(reader, args)
		assertSQLState(t, err, "42501")
	})
	if err = owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.customer_funding_journal").Scan(&count); err != nil || count != 0 {
		t.Fatalf("proposal changed money: %d %v", count, err)
	}
}
