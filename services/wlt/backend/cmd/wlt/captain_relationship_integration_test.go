package main

import (
	"context"
	"database/sql"
	"os"
	"strings"
	"testing"
)

func verifyCaptainFinancialRelationship(t *testing.T, ctx context.Context, owner, reader, dsh *sql.DB, sandboxDSN, identityOrigin, dshOrigin, walletOrigin, captain, customer, proposer, finance, other string) {
	t.Helper()
	digest := strings.Repeat("a", 64) // Disposable terms identity; not a signed contract.
	provider := os.Getenv("WLT_OWNER_TEST_PROVIDER_ORIGIN")
	run := func(token, command string, args ...string) (string, error) {
		var out strings.Builder
		err := runSandboxFunding(ctx, command, args, strings.NewReader(token+"\n"), &out, func(key string) string {
			return map[string]string{"BTHWANI_ISOLATED_TEST_MODE": "true", "WLT_SANDBOX_DATABASE_URL": sandboxDSN, "WLT_IDENTITY_ORIGIN": identityOrigin, "WLT_DSH_ORIGIN": dshOrigin, "WLT_SANDBOX_PROVIDER_ORIGIN": provider}[key]
		})
		return strings.TrimSpace(out.String()), err
	}
	decision := func(token, action, revision, ref, terms, want string) {
		t.Helper()
		state, err := run(token, "record-sandbox-captain-financial-relationship", "wallet-two", revision, terms, ref, action)
		if (want == "" && (err == nil || state != "")) || (want != "" && (err != nil || state != want)) {
			t.Fatalf("relationship %s %s: got %q %v want %q", action, ref, state, err, want)
		}
	}
	cash := func(token, ref, amount, want string) {
		t.Helper()
		state, err := run(token, "verify-sandbox-captain-provider-funding", ref, amount)
		if (want == "" && (err == nil || state != "")) || (want != "" && (err != nil || state != want)) {
			t.Fatalf("captain provider %s: got %q %v want %q", ref, state, err, want)
		}
	}
	// A role, standing, or another wallet's authorization is insufficient.
	cash(captain, "cash-in-captain-accepted-01", "19", "")
	decision(other, "PROPOSE", "0", "relationship-denied", digest, "")
	decision(proposer, "PROPOSE", "0", "relationship-propose", digest, "RECORDED")
	decision(finance, "ACTIVATE", "1", "relationship-premature", digest, "")
	decision(customer, "ACCEPT", "1", "relationship-foreign", digest, "")
	decision(captain, "ACCEPT", "1", "relationship-wrong-terms", strings.Repeat("b", 64), "")
	decision(captain, "ACCEPT", "1", "relationship-accept", digest, "RECORDED")
	decision(proposer, "ACTIVATE", "2", "relationship-self-review", digest, "")
	decision(finance, "ACTIVATE", "2", "relationship-activate", digest, "RECORDED")
	decision(finance, "ACTIVATE", "2", "relationship-activate", digest, "REPLAYED")
	cash(customer, "cash-in-captain-accepted-01", "19", "")
	cash(captain, "cash-in-captain-failed-01", "13", "")
	cash(captain, "cash-in-captain-accepted-01", "19", "POSTED")
	cash(captain, "cash-in-captain-accepted-01", "19", "REPLAYED")
	cash(captain, "cash-in-captain-accepted-01", "20", "")

	// Late external success is evidence, not renewed financial authority.
	// Bind both pending references to the original activation before changing
	// standing or ending the relationship. Use the existing native provider
	// fixture to derive two independently controlled, initially pending facts.
	const standingRef = "cash-in-captain-standing-retired"
	const endedRef = "cash-in-captain-relationship-ended"
	confirmStanding := configureProviderTransition(t, ctx, "cash-in-captain-accepted-01", standingRef, "SUCCEEDED")
	confirmEnded := configureProviderTransition(t, ctx, "cash-in-captain-accepted-01", endedRef, "SUCCEEDED")
	pendingSnapshot := func(ref string) string {
		t.Helper()
		var snapshot string
		err := owner.QueryRowContext(ctx, `SELECT to_jsonb(i)::text
			FROM wlt.funding_intents i
			WHERE i.intent_id='sandbox-'||$1 AND i.provider_reference=$1
			AND i.actor_id='wallet-two' AND i.purpose='CAPTAIN_BALANCE_FUNDING'
			AND i.evidence_kind='PROVIDER' AND i.provider_id='sandbox'
			AND i.amount_yer=19 AND i.currency='YER' AND i.relationship_revision=3
			AND NOT EXISTS (SELECT 1 FROM wlt.wallet_funding_journal j
				WHERE j.funding_id=i.intent_id OR (j.provider_id=i.provider_id AND j.provider_reference=i.provider_reference))`, ref).Scan(&snapshot)
		if err != nil || snapshot == "" {
			t.Fatalf("original unposted Captain intent %s unavailable: %v", ref, err)
		}
		return snapshot
	}
	pending := make(map[string]string, 2)
	for _, ref := range []string{standingRef, endedRef} {
		state, err := run(captain, "verify-sandbox-captain-provider-funding", ref, "19")
		if err == nil || !strings.Contains(err.Error(), "sandbox provider funding not confirmed") || state != "" {
			t.Fatalf("pending Captain funding %s: receipt=%q err=%v", ref, state, err)
		}
		pending[ref] = pendingSnapshot(ref)
	}
	assertRetained := func() {
		t.Helper()
		for _, ref := range []string{standingRef, endedRef} {
			state, err := run(captain, "read-sandbox-captain-funding-status", ref, "19", "PROVIDER")
			if err != nil || state != "UNCONFIRMED" || pendingSnapshot(ref) != pending[ref] {
				t.Fatalf("late evidence changed original intent %s: receipt=%q err=%v", ref, state, err)
			}
		}
	}
	denyLateEvidence := func(ref, wantError string) {
		t.Helper()
		state, err := run(captain, "verify-sandbox-captain-provider-funding", ref, "19")
		if err == nil || state != "" || !strings.Contains(err.Error(), wantError) {
			t.Fatalf("late Captain evidence %s not rejected at required authority boundary: receipt=%q err=%v", ref, state, err)
		}
		assertRetained()
	}

	executeFixture(t, ctx, dsh, "UPDATE dsh_test_wlt_agreement.captain_standing SET status='SUSPENDED',version=version+1 WHERE actor_id='wallet-two'")
	cash(captain, "cash-in-captain-accepted-01", "19", "")
	confirmStanding()
	denyLateEvidence(standingRef, "current session for the requested wallet role")
	decision(captain, "END_CAPTAIN", "3", "relationship-end", digest, "RECORDED")
	confirmEnded()
	denyLateEvidence(endedRef, "current session for the requested wallet role")
	executeFixture(t, ctx, dsh, "UPDATE dsh_test_wlt_agreement.captain_standing SET status='APPROVED',version=version+1 WHERE actor_id='wallet-two'")
	cash(captain, "cash-in-captain-accepted-01", "19", "")
	for _, ref := range []string{standingRef, endedRef} {
		denyLateEvidence(ref, "conflicts with an existing funding intent or posting")
	}
	// No retroactive rebind after ending, even when the operator proposes again.
	decision(proposer, "PROPOSE", "4", "relationship-repropose", digest, "RECORDED")
	decision(captain, "ACCEPT", "5", "relationship-reaccept", digest, "RECORDED")
	decision(finance, "ACTIVATE", "6", "relationship-reactivate", digest, "RECORDED")
	cash(captain, "cash-in-captain-accepted-01", "19", "")
	for _, ref := range []string{standingRef, endedRef} {
		denyLateEvidence(ref, "conflicts with an existing funding intent or posting")
	}
	decision(finance, "END_FINANCE", "7", "relationship-close", digest, "RECORDED")
	assertRetained()
	t.Log("WLT_CAPTAIN_LATE_PROVIDER_EVIDENCE_PASS confirmed_after_suspension=true confirmed_after_termination=true replacement_denied=true original_intents_unchanged=true zero_postings=true")
	// Ending authority to post does not erase the historical funding fact.
	for _, tc := range []struct{ token, command, ref, amount, want string }{
		{captain, "read-sandbox-captain-funding-status", "cash-in-captain-accepted-01", "19", "POSTED"},
		{captain, "read-sandbox-captain-funding-status", "cash-in-captain-failed-01", "13", "UNCONFIRMED"},
		{customer, "read-sandbox-funding-status", "cash-in-captain-accepted-01", "19", "UNAVAILABLE"},
	} {
		state, err := run(tc.token, tc.command, tc.ref, tc.amount, "PROVIDER")
		if err != nil || state != tc.want {
			t.Fatalf("historical Captain funding status: %q %v want %q", state, err, tc.want)
		}
	}
	var events, posts, fee, net int64
	if err := owner.QueryRowContext(ctx, `SELECT (SELECT count(*) FROM wlt.captain_financial_relationship_events WHERE actor_id='wallet-two'),
       (SELECT count(*) FROM wlt.wallet_funding_journal WHERE provider_reference='cash-in-captain-accepted-01'),
       (SELECT provider_fee_yer FROM wlt.wallet_funding_journal WHERE funding_id='sandbox-cash-in-captain-accepted-01'),
       (SELECT sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END) FROM wlt.wallet_funding_entries WHERE funding_id='sandbox-cash-in-captain-accepted-01')`).Scan(&events, &posts, &fee, &net); err != nil || events != 8 || posts != 1 || fee != 2 || net != 0 {
		t.Fatalf("relationship durability events=%d posts=%d fee=%d net=%d err=%v", events, posts, fee, net, err)
	}
	if _, err := reader.ExecContext(ctx, "SELECT * FROM wlt.captain_financial_relationship_events"); err == nil {
		t.Fatal("serving role read private relationship")
	}
	if _, err := owner.ExecContext(ctx, "DELETE FROM wlt.captain_financial_relationship_events WHERE false"); err == nil {
		t.Fatal("mutable relationship history")
	}
	if body := readWallet(t, ctx, walletOrigin, captain, "/v1/captains/me/personal-funding", 200); !strings.Contains(string(body), `"postedPersonalFundingYer":"48"`) {
		t.Fatalf("captain gross readback %s", body)
	}
}
