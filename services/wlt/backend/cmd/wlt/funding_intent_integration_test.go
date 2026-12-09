package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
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

// FR8 observes the actual role-scoped historical command against the same
// durable owner records created by the funding, reversal and relationship tests.
// A successful read (including a denial or lost receipt) must neither change
// those records nor inquire at the existing isolated provider.
func verifyHistoricalFundingStatus(t *testing.T, ctx context.Context, owner, reader, identity *sql.DB,
	sandboxDSN, identityOrigin, customer, captain string, session func(string, string, byte) string,
) {
	t.Helper()
	executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actor_roles(actor_id,role,status) VALUES ('wallet-empty','captain','ACTIVE')")
	foreignCustomer := session("wallet-one", "customer", 201)
	foreignCaptain := session("wallet-empty", "captain", 202)
	invalidSession := func(role string, marker byte, expired bool) string {
		t.Helper()
		opaque := bytes.Repeat([]byte{marker}, 32)
		digest := sha256.Sum256(opaque)
		executeFixture(t, ctx, identity, `INSERT INTO identity_test_wlt.auth_sessions
			(token_digest,actor_id,role,actor_version,role_version,issued_at,expires_at,revoked_at)
			VALUES ($1,'wallet-two',$2,1,1,clock_timestamp()-interval '2 hours',
				CASE WHEN $3 THEN clock_timestamp()-interval '1 hour' ELSE clock_timestamp()+interval '1 hour' END,
				CASE WHEN $3 THEN NULL ELSE clock_timestamp() END)`, digest[:], role, expired)
		return base64.RawURLEncoding.EncodeToString(opaque)
	}
	expiredCustomer := invalidSession("customer", 203, true)
	expiredCaptain := invalidSession("captain", 204, true)
	revokedCustomer := invalidSession("customer", 205, false)
	revokedCaptain := invalidSession("captain", 206, false)

	snapshot := func() string {
		t.Helper()
		var state string
		// Compare exact rows and all affected balance and journal projections,
		// not just counts that could hide a changed monetary value or identity.
		if err := owner.QueryRowContext(ctx, `SELECT jsonb_build_object(
			'intents',(SELECT jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)) FROM wlt.funding_intents x),
			'journal',(SELECT jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)) FROM wlt.wallet_funding_journal x),
			'entries',(SELECT jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)) FROM wlt.wallet_funding_entries x),
			'balances',(SELECT jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)) FROM wlt.wallet_funding_balances x),
			'availability',(SELECT jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)) FROM wlt.customer_wallet_availability x),
			'allocations',(SELECT jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)) FROM wlt.order_payment_allocations x),
			'releases',(SELECT jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)) FROM wlt.order_payment_releases x),
			'relationships',(SELECT jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)) FROM wlt.captain_financial_relationship_events x)
		)::text`).Scan(&state); err != nil || state == "" {
			t.Fatalf("historical funding owner snapshot unavailable: %v", err)
		}
		return state
	}
	providerCount := func() int {
		t.Helper()
		var result struct {
			Count                  *int `json:"count"`
			RequestJournalDisabled bool `json:"requestJournalDisabled"`
		}
		body := providerFixtureRequest(t, ctx, http.MethodPost, "/__admin/requests/count",
			map[string]string{"method": "GET", "urlPathPattern": "/sandbox/v1/funding/.*"}, http.StatusOK)
		if err := json.Unmarshal(body, &result); err != nil || result.Count == nil ||
			*result.Count < 1 || result.RequestJournalDisabled {
			t.Fatalf("native provider request evidence unavailable: %v", err)
		}
		return *result.Count
	}
	env := func(key string) string {
		return map[string]string{
			"BTHWANI_ISOLATED_TEST_MODE":  "true",
			"WLT_SANDBOX_DATABASE_URL":    sandboxDSN,
			"WLT_IDENTITY_ORIGIN":         identityOrigin,
			"WLT_SANDBOX_PROVIDER_ORIGIN": isolatedProviderOrigin,
		}[key]
	}
	const (
		customerCommand = "read-sandbox-funding-status"
		captainCommand  = "read-sandbox-captain-funding-status"
		authorityError  = "current session for the requested wallet role"
		conflictError   = "conflicts with an existing funding intent or posting"
	)
	before, requests := snapshot(), providerCount()
	for _, tc := range []struct {
		name, command, token, reference, amount, kind, want, wantError string
	}{
		{"customer missing", customerCommand, customer, "historical-missing-01", "17", "PROVIDER", "UNAVAILABLE", ""},
		{"customer foreign actor", customerCommand, foreignCustomer, "cash-in-accepted-01", "18", "SYNTHETIC", "UNAVAILABLE", ""},
		{"customer foreign role", customerCommand, customer, "cash-in-captain-accepted-01", "19", "PROVIDER", "UNAVAILABLE", ""},
		{"customer unconfirmed", customerCommand, customer, "cash-in-failed-01", "11", "PROVIDER", "UNCONFIRMED", ""},
		{"customer posted", customerCommand, customer, "cash-in-accepted-01", "17", "PROVIDER", "POSTED", ""},
		{"customer reversed", customerCommand, customer, "interrupted-credit", "9", "SYNTHETIC", "REVERSED", ""},
		{"customer amount conflict", customerCommand, customer, "cash-in-accepted-01", "18", "PROVIDER", "", conflictError},
		{"customer kind conflict", customerCommand, customer, "cash-in-accepted-01", "17", "SYNTHETIC", "", conflictError},
		{"customer expired", customerCommand, expiredCustomer, "cash-in-accepted-01", "17", "PROVIDER", "", authorityError},
		{"customer revoked", customerCommand, revokedCustomer, "cash-in-accepted-01", "17", "PROVIDER", "", authorityError},
		{"customer wrong session role", customerCommand, captain, "cash-in-accepted-01", "17", "PROVIDER", "", authorityError},
		{"captain missing", captainCommand, captain, "historical-missing-01", "19", "PROVIDER", "UNAVAILABLE", ""},
		{"captain foreign actor", captainCommand, foreignCaptain, "cash-in-captain-accepted-01", "20", "SYNTHETIC", "UNAVAILABLE", ""},
		{"captain foreign role", captainCommand, captain, "cash-in-accepted-01", "17", "PROVIDER", "UNAVAILABLE", ""},
		{"captain unconfirmed after termination", captainCommand, captain, "cash-in-captain-failed-01", "13", "PROVIDER", "UNCONFIRMED", ""},
		{"captain posted after termination", captainCommand, captain, "cash-in-captain-accepted-01", "19", "PROVIDER", "POSTED", ""},
		{"captain reversed after termination", captainCommand, captain, "captain-personal-proof", "100", "SYNTHETIC", "REVERSED", ""},
		{"captain amount conflict", captainCommand, captain, "cash-in-captain-accepted-01", "20", "PROVIDER", "", conflictError},
		{"captain kind conflict", captainCommand, captain, "cash-in-captain-accepted-01", "19", "SYNTHETIC", "", conflictError},
		{"captain expired", captainCommand, expiredCaptain, "cash-in-captain-accepted-01", "19", "PROVIDER", "", authorityError},
		{"captain revoked", captainCommand, revokedCaptain, "cash-in-captain-accepted-01", "19", "PROVIDER", "", authorityError},
		{"captain wrong session role", captainCommand, customer, "cash-in-captain-accepted-01", "19", "PROVIDER", "", authorityError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var receipt strings.Builder
			err := runSandboxFunding(ctx, tc.command, []string{tc.reference, tc.amount, tc.kind},
				strings.NewReader(tc.token+"\n"), &receipt, env)
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) || receipt.Len() != 0 {
					t.Fatalf("historical status denial: receipt=%q err=%v", receipt.String(), err)
				}
			} else if err != nil || receipt.String() != tc.want+"\n" {
				t.Fatalf("historical status: receipt=%q err=%v want=%s", receipt.String(), err, tc.want)
			}
		})
	}
	for _, tc := range []struct{ command, token, reference, amount string }{
		{customerCommand, customer, "cash-in-accepted-01", "17"},
		{captainCommand, captain, "cash-in-captain-accepted-01", "19"},
	} {
		t.Run(tc.command+" lost receipt", func(t *testing.T) {
			args := []string{tc.reference, tc.amount, "PROVIDER"}
			if err := runSandboxFunding(ctx, tc.command, args, strings.NewReader(tc.token+"\n"), lostConfirmation{}, env); !errors.Is(err, io.ErrClosedPipe) {
				t.Fatalf("historical status receipt was not lost: %v", err)
			}
			var receipt strings.Builder
			if err := runSandboxFunding(ctx, tc.command, args, strings.NewReader(tc.token+"\n"), &receipt, env); err != nil || receipt.String() != "POSTED\n" {
				t.Fatalf("same historical reference did not recover: %q %v", receipt.String(), err)
			}
		})
	}
	for _, role := range []string{"customer", "captain"} {
		var state string
		err := reader.QueryRowContext(ctx, "SELECT wlt.read_sandbox_funding_status($1,$2,$3,$4,$5)",
			"cash-in-accepted-01", "wallet-two", 17, role, "PROVIDER").Scan(&state)
		assertSQLState(t, err, "42501")
	}
	if after := snapshot(); before != after {
		t.Fatal("historical status altered durable funding records or projections")
	}
	if after := providerCount(); requests != after {
		t.Fatalf("historical status made provider inquiries: before=%d after=%d", requests, after)
	}
	if !t.Failed() {
		t.Log("WLT_FUNDING_STATUS_FR8_PASS both_roles=true exact_durable_rows_unchanged=true provider_requests_unchanged=true actual_expired_revoked_sessions=true lost_receipt_recovered=true")
	}
}
