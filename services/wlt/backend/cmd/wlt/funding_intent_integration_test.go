package main

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"testing"
)

// Explicit synthetic owner fixtures preserve the historical test timestamps;
// production operations never use this fixture SQL.
const fundingIntentFixture = `INSERT INTO wlt.funding_intents
	(intent_id,actor_id,purpose,evidence_kind,provider_id,provider_reference,amount_yer,currency,recorded_at)
	VALUES($1,$2,'CUSTOMER_BALANCE_FUNDING',$3,$4,$5,$6,'YER',TIMESTAMPTZ '0001-01-01 00:00:00.000001+00')`

func verifyCoreFundingIntent(t *testing.T, ctx context.Context, owner, runtime *sql.DB) {
	t.Helper()
	const id, actor, ref = "intent-core-proof", "intent-proof-actor", "intent-proof-reference"
	for _, tc := range []struct {
		name, id, actor, role, provider, reference, currency string
		amount                                               int64
		allow                                                bool
	}{
		{"exact", id, actor, "customer", "synthetic", ref, "YER", 17, true},
		{"missing intent", "intent-core-missing", actor, "customer", "synthetic", ref, "YER", 17, false},
		{"foreign actor", id, "foreign-actor", "customer", "synthetic", ref, "YER", 17, false},
		{"foreign purpose", id, actor, "captain", "synthetic", ref, "YER", 17, false},
		{"foreign rail", id, actor, "customer", "sandbox", ref, "YER", 17, false},
		{"foreign reference", id, actor, "customer", "synthetic", "other-reference", "YER", 17, false},
		{"foreign currency", id, actor, "customer", "synthetic", ref, "USD", 17, false},
		{"changed amount", id, actor, "customer", "synthetic", ref, "YER", 18, false},
	} {
		t.Run("intent journal match "+tc.name, func(t *testing.T) {
			tx, err := owner.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			if _, err := tx.ExecContext(ctx, fundingIntentFixture, id, actor, "SYNTHETIC", "synthetic", ref, int64(17)); err != nil {
				t.Fatal(err)
			}
			_, err = tx.ExecContext(ctx, `INSERT INTO wlt.wallet_funding_journal
				(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,currency)
				VALUES($1,$2,$3,$4,$5,$6,0,$7)`, tc.id, tc.actor, tc.role, tc.provider, tc.reference, tc.amount, tc.currency)
			if !tc.allow {
				assertSQLState(t, err, "23514")
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var posted int64
			if err := tx.QueryRowContext(ctx, "SELECT balance_yer FROM wlt.customer_wallet_balances WHERE actor_id=$1", actor).Scan(&posted); err != nil || posted != 17 {
				t.Fatalf("intent-backed funding=%d %v", posted, err)
			}
		})
	}
	// The ledger owner must enforce evidence kind for either beneficiary role,
	// not rely on the sandbox command having supplied a zero fee.
	for _, role := range []string{"customer", "captain"} {
		for _, kind := range []string{"SYNTHETIC", "PROVIDER"} {
			// Provider Captain posting requires a separate relationship contract.
			// Do not turn absent financial authority into an accepted fixture.
			if role == "captain" && kind == "PROVIDER" {
				continue
			}
			for _, fee := range []int64{0, 2, 19} {
				t.Run(fmt.Sprintf("intent evidence %s %s fee=%d", role, kind, fee), func(t *testing.T) {
					tx, err := owner.BeginTx(ctx, nil)
					if err != nil {
						t.Fatal(err)
					}
					defer tx.Rollback()
					const key = "intent-core-evidence"
					purpose := strings.ToUpper(role) + "_BALANCE_FUNDING"
					if _, err := tx.ExecContext(ctx, `INSERT INTO wlt.funding_intents
						(intent_id,actor_id,purpose,evidence_kind,provider_id,provider_reference,amount_yer)
						VALUES($1,$2,$3,$4,'sandbox',$1,19)`, key, actor, purpose, kind); err != nil {
						t.Fatal(err)
					}
					_, err = tx.ExecContext(ctx, `INSERT INTO wlt.wallet_funding_journal
						(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer)
						VALUES($1,$2,$3,'sandbox',$1,19,$4)`, key, actor, role, fee)
					if kind == "SYNTHETIC" && fee != 0 {
						assertSQLState(t, err, "23514")
						return
					}
					if err != nil {
						t.Fatal(err)
					}
					var gross, clearing, expense, net int64
					if err := tx.QueryRowContext(ctx, `SELECT
						COALESCE(sum(amount_yer) FILTER (WHERE account = $2),0),
						COALESCE(sum(amount_yer) FILTER (WHERE account = 'funding_clearing'),0),
						COALESCE(sum(amount_yer) FILTER (WHERE account = 'platform_cash_in_provider_fee_expense'),0),
						COALESCE(sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END),0)
						FROM wlt.wallet_funding_entries WHERE funding_id=$1`, key, map[string]string{
						"customer": "customer_wallet_liability", "captain": "captain_personal_funding_liability",
					}[role]).Scan(&gross, &clearing, &expense, &net); err != nil ||
						gross != 19 || clearing != 19-fee || expense != fee || net != 0 {
						t.Fatalf("funding projection gross=%d clearing=%d expense=%d net=%d err=%v", gross, clearing, expense, net, err)
					}
				})
			}
		}
	}
	for _, command := range []string{
		"UPDATE wlt.funding_intents SET amount_yer=99",
		"DELETE FROM wlt.funding_intents WHERE false",
		"TRUNCATE wlt.funding_intents",
	} {
		_, err := owner.ExecContext(ctx, command)
		assertSQLState(t, err, "23514")
	}
	_, err := runtime.ExecContext(ctx, "SELECT * FROM wlt.funding_intents")
	assertSQLState(t, err, "42501")
	var retained int
	if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.funding_intents WHERE intent_id LIKE 'intent-core-%'").Scan(&retained); err != nil || retained != 0 {
		t.Fatalf("core intent fixture leaked: %d %v", retained, err)
	}
	if !t.Failed() {
		t.Log("WLT_FUNDING_INTENT_CORE_PASS exact_match=true immutable=true private=true rollback=true")
	}
}
