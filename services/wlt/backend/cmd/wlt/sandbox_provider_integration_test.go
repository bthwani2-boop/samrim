package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// The existing disposable owner stage starts the pinned payment-mock image
// in its own network-none namespace. Never point this administrative fixture
// control at a serving provider or a shared development container.
const isolatedProviderOrigin = "http://127.0.0.1:8080"

func providerFixtureRequest(t *testing.T, ctx context.Context, method, path string, document any, expected int) []byte {
	t.Helper()
	if os.Getenv("WLT_OWNER_TEST_PROVIDER_ORIGIN") != isolatedProviderOrigin {
		t.Fatal("disposable provider origin not admitted")
	}
	client := &http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
		Timeout:       3 * time.Second,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
	defer client.CloseIdleConnections()
	var input io.Reader
	if document != nil {
		body, err := json.Marshal(document)
		if err != nil {
			t.Fatal(err)
		}
		input = strings.NewReader(string(body))
	}
	req, err := http.NewRequestWithContext(ctx, method, isolatedProviderOrigin+path, input)
	if err != nil {
		t.Fatal(err)
	}
	if input != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("isolated WireMock fixture unavailable: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != expected {
		t.Fatalf("isolated WireMock %s %s: status=%d want=%d", method, path, res.StatusCode, expected)
	}
	const limit = 64 * 1024
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(body) > limit {
		t.Fatalf("isolated WireMock response unavailable: %v", err)
	}
	return body
}

func setProviderDelay(t *testing.T, ctx context.Context, delay int) {
	t.Helper()
	providerFixtureRequest(t, ctx, http.MethodPost, "/__admin/settings", map[string]int{"fixedDelay": delay}, http.StatusOK)
}

// Model the admitted provider evidence with native WireMock scenarios. A
// separate synthetic reference derives its exact payload from a canonical
// fixture, never changes that fixture, and must not already exist. Inquiry
// never advances a payment; only this isolated test controls the transition.
func configureProviderTransition(t *testing.T, ctx context.Context, source, reference, terminal string) func() {
	t.Helper()
	const fundingPath = "/sandbox/v1/funding/"
	path := fundingPath + reference
	scenario := "owner-funding-" + reference
	var evidence map[string]string
	if err := json.Unmarshal(providerFixtureRequest(t, ctx, http.MethodGet, fundingPath+source, nil, http.StatusOK), &evidence); err != nil ||
		evidence["reference"] != source || evidence["status"] != terminal ||
		(terminal != "SUCCEEDED" && terminal != "FAILED") {
		t.Fatalf("invalid original provider fixture: %s %v", source, err)
	}
	assertEvidence := func(ref, want string) {
		t.Helper()
		var current map[string]string
		if err := json.Unmarshal(providerFixtureRequest(t, ctx, http.MethodGet, fundingPath+ref, nil, http.StatusOK), &current); err != nil ||
			len(current) != len(evidence) || current["reference"] != ref || current["status"] != want {
			t.Fatalf("invalid provider state %s: want=%s err=%v", ref, want, err)
		}
		for field, value := range evidence {
			if field != "status" && field != "reference" && current[field] != value {
				t.Fatalf("provider changed %s under reference %s", field, ref)
			}
		}
	}
	if source != reference {
		providerFixtureRequest(t, ctx, http.MethodGet, path, nil, http.StatusNotFound)
	}
	for _, state := range []string{"Started", terminal} {
		body := make(map[string]string, len(evidence))
		for key, value := range evidence {
			body[key] = value
		}
		body["reference"] = reference
		if state == "Started" {
			body["status"] = "PENDING"
		}
		providerFixtureRequest(t, ctx, http.MethodPost, "/__admin/mappings", map[string]any{
			"name": scenario + "-" + state, "priority": 1,
			"scenarioName": scenario, "requiredScenarioState": state,
			"request": map[string]string{"method": http.MethodGet, "url": path},
			"response": map[string]any{
				"status": http.StatusOK, "jsonBody": body,
				"headers": map[string]string{"Content-Type": "application/json", "Cache-Control": "no-store"},
			},
		}, http.StatusCreated)
	}
	assertState := func(want string) {
		t.Helper()
		assertEvidence(reference, want)
		if source != reference {
			assertEvidence(source, terminal)
		}
	}
	assertState("PENDING")
	return func() {
		t.Helper()
		assertState("PENDING")
		providerFixtureRequest(t, ctx, http.MethodPut, "/__admin/scenarios/"+scenario+"/state",
			map[string]string{"state": terminal}, http.StatusOK)
		assertState(terminal)
	}
}

// Lose the actual CLI receipt for the unique posting, not for its replays.
type providerReceipt struct{ strings.Builder }

func (w *providerReceipt) Write(p []byte) (int, error) {
	if string(p) == "POSTED\n" {
		return lostConfirmation{}.Write(p)
	}
	return w.Builder.Write(p)
}

func testVerifiedSandboxProviderFunding(t *testing.T, ctx context.Context, owner *sql.DB,
	sandboxDSN, identityOrigin, walletOrigin, customerToken, revokedToken, merchantToken string,
) {
	t.Helper()
	if os.Getenv("WLT_OWNER_TEST_PROVIDER_ORIGIN") != isolatedProviderOrigin {
		t.Fatal("disposable owner stage must supply the isolated WireMock provider")
	}
	// All static provider responses belong exclusively to the existing
	// tests/infra/payment-mock/mappings fixture, not a second Go simulator.
	env := map[string]string{
		"BTHWANI_ISOLATED_TEST_MODE":  "true",
		"WLT_SANDBOX_DATABASE_URL":    sandboxDSN,
		"WLT_IDENTITY_ORIGIN":         identityOrigin,
		"WLT_SANDBOX_PROVIDER_ORIGIN": isolatedProviderOrigin,
	}
	run := func(token, reference, amount string, output io.Writer) error {
		return runSandboxFunding(ctx, "verify-sandbox-provider-funding", []string{reference, amount},
			strings.NewReader(token+"\n"), output, func(key string) string { return env[key] })
	}
	status := func(ref, amount, want string) {
		t.Helper()
		var out strings.Builder
		err := runSandboxFunding(ctx, "read-sandbox-funding-status", []string{ref, amount, "PROVIDER"}, strings.NewReader(customerToken+"\n"), &out, func(key string) string {
			if key == "WLT_SANDBOX_PROVIDER_ORIGIN" {
				return "" // Historical owner read must not consult the provider.
			}
			return env[key]
		})
		if err != nil || out.String() != want+"\n" {
			t.Fatalf("provider funding status %s: %q %v want %s", ref, out.String(), err, want)
		}
	}
	const reference = "cash-in-accepted-01"
	status(reference, "17", "UNAVAILABLE")
	for _, tc := range []struct{ token, ref, amount string }{
		{customerToken, "cash-in-pending-01", "11"},
		{customerToken, "cash-in-failed-01", "11"},
		{customerToken, "cash-in-wrong-actor", "11"},
		{customerToken, "cash-in-wrong-amount", "11"},
		{customerToken, "cash-in-wrong-currency", "11"},
		{customerToken, "cash-in-wrong-purpose", "11"},
		{customerToken, "cash-in-server-error", "11"},
		{customerToken, "cash-in-redirect-01", "11"},
		{customerToken, "cash-in-delayed-01", "11"},
		{customerToken, "cash-in-missing-01", "11"},
		{revokedToken, reference, "17"},
		{merchantToken, reference, "17"},
	} {
		if err := run(tc.token, tc.ref, tc.amount, io.Discard); err == nil {
			t.Errorf("unverified or unauthorized sandbox funding succeeded: %s", tc.ref)
		}
	}
	// Fault-inject inconsistent Identity while retaining real PostgreSQL
	// and the canonical provider record. No other actor may receive it.
	var identityReads atomic.Int32
	changedIdentity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		actor := "wallet-two"
		if identityReads.Add(1) > 1 {
			actor = "wallet-one"
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"actorId": actor, "role": "customer", "sessionExpiresAt": "2099-01-01T00:00:00Z",
		})
	}))
	defer changedIdentity.Close()
	err := runSandboxFunding(ctx, "verify-sandbox-provider-funding", []string{reference, "17"},
		strings.NewReader(customerToken+"\n"), io.Discard, func(key string) string {
			if key == "WLT_IDENTITY_ORIGIN" {
				return changedIdentity.URL
			}
			return env[key]
		})
	if err == nil || !strings.Contains(err.Error(), "provider actor changed") || identityReads.Load() != 2 {
		t.Fatalf("provider funding accepted inconsistent Identity actor or failed for another reason: reads=%d context=%v err=%v", identityReads.Load(), ctx.Err(), err)
	}
	assertBalance := func(want string) {
		t.Helper()
		body := readWallet(t, ctx, walletOrigin, customerToken, "/v1/wallets/me", 200)
		var balance map[string]string
		if err := json.Unmarshal(body, &balance); err != nil || balance["balanceYer"] != want {
			t.Fatalf("provider-confirmed WLT balance=%s want=%s err=%v", body, want, err)
		}
	}
	assertJournal := func(want int) {
		t.Helper()
		var count int
		if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE provider_reference LIKE 'cash-in-%'").Scan(&count); err != nil || count != want {
			t.Fatalf("provider journal count=%d want=%d err=%v", count, want, err)
		}
	}
	assertIntent := func(ref string, amount int64, want int) {
		t.Helper()
		var count int
		if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.funding_intents WHERE intent_id=$1 AND actor_id='wallet-two' AND purpose='CUSTOMER_BALANCE_FUNDING' AND evidence_kind='PROVIDER' AND provider_id='sandbox' AND provider_reference=$2 AND amount_yer=$3 AND currency='YER'", "sandbox-"+ref, ref, amount).Scan(&count); err != nil || count != want {
			t.Fatalf("provider intent=%s count=%d want=%d err=%v", ref, count, want, err)
		}
	}
	assertIntent(reference, 17, 0)
	assertJournal(0)
	assertBalance("41")

	// Repeated inquiries on the same payment must not advance or credit it.
	// The independent failed payment must not affect the journal or balance.
	confirm := configureProviderTransition(t, ctx, reference, reference, "SUCCEEDED")
	fail := configureProviderTransition(t, ctx, "cash-in-failed-01", "cash-in-failed-01", "FAILED")
	denyUnconfirmed := func(ref, amount string) {
		t.Helper()
		var output strings.Builder
		if err := run(customerToken, ref, amount, &output); err == nil ||
			!strings.Contains(err.Error(), "sandbox provider funding not confirmed") || output.Len() != 0 {
			t.Fatalf("unconfirmed provider evidence yielded a receipt: %s output=%q err=%v", ref, output.String(), err)
		}
		assertJournal(0)
		assertBalance("41")
	}
	for range 2 {
		denyUnconfirmed(reference, "17")
		assertIntent(reference, 17, 1)
		status(reference, "17", "UNCONFIRMED")
		denyUnconfirmed("cash-in-failed-01", "11")
		assertIntent("cash-in-failed-01", 11, 1)
	}
	fail()
	denyUnconfirmed("cash-in-failed-01", "11")
	denyUnconfirmed(reference, "17")
	if err := runSandboxFunding(ctx, "post-sandbox-funding", []string{reference, "17"}, strings.NewReader(customerToken+"\n"), io.Discard, func(key string) string { return env[key] }); err == nil || !strings.Contains(err.Error(), "conflicts") {
		t.Fatalf("direct posting substituted provider intent: %v", err)
	}
	if err := run(customerToken, reference, "18", io.Discard); err == nil || !strings.Contains(err.Error(), "conflicts") {
		t.Fatalf("pending intent amount changed: %v", err)
	}
	assertIntent(reference, 17, 1)
	assertJournal(0)
	confirm()
	t.Log("WLT_PROVIDER_STATEFUL_PENDING_FAILED_PASS same_reference=true journal=0 balance=41")

	// A real provider response deadline must not create a credit. Restore
	// the same provider and reconcile the original reference, never a new one.
	unknown := func() {
		t.Helper()
		setProviderDelay(t, ctx, 2500)
		start := time.Now()
		err := run(customerToken, reference, "17", io.Discard)
		elapsed := time.Since(start)
		setProviderDelay(t, ctx, 0)
		if err == nil || !strings.Contains(err.Error(), "sandbox provider response unconfirmed") || elapsed < time.Second {
			t.Fatalf("expected a connected provider deadline, got elapsed=%s err=%v", elapsed, err)
		}
	}
	unknown()
	assertJournal(0)
	assertBalance("41")

	const attempts = 8
	results := make(chan string, attempts)
	var group sync.WaitGroup
	for range attempts {
		group.Go(func() {
			var output providerReceipt
			err := run(customerToken, reference, "17", &output)
			if errors.Is(err, io.ErrClosedPipe) && output.Len() == 0 {
				results <- "LOST_POSTED"
				return
			}
			if err != nil {
				t.Errorf("confirmed provider credit failed: %v", err)
			}
			results <- strings.TrimSpace(output.String())
		})
	}
	group.Wait()
	close(results)
	lost, replayed := 0, 0
	for state := range results {
		switch state {
		case "LOST_POSTED":
			lost++
		case "REPLAYED":
			replayed++
		default:
			t.Errorf("unexpected sandbox provider outcome %q", state)
		}
	}
	if lost != 1 || replayed != attempts-1 {
		t.Fatalf("expected one lost posting receipt and %d replays, got %d and %d", attempts-1, lost, replayed)
	}
	if err := run(customerToken, reference, "18", io.Discard); err == nil {
		t.Fatal("changed amount was accepted for existing provider reference")
	}
	assertJournal(1)
	assertBalance("58")
	// The existing immutable reference must bind the fee as well as the gross.
	// Only the disposable sandbox principal can attempt this owner command.
	sandbox := openTestDB(t, sandboxDSN)
	var changedFeeOutcome string
	if err := sandbox.QueryRowContext(ctx, "SELECT wlt.apply_sandbox_wallet_funding($1,$2,$3,$4,'customer','POST_PROVIDER',NULL)", reference, "wallet-two", 17, 4).Scan(&changedFeeOutcome); err != nil || changedFeeOutcome != "CONFLICT" {
		t.Fatalf("changed fee replay outcome=%q err=%v", changedFeeOutcome, err)
	}
	var legs string
	if err := owner.QueryRowContext(ctx, `SELECT string_agg(account||':'||side||':'||amount_yer, ',' ORDER BY account)
		FROM wlt.wallet_funding_entries WHERE funding_id='sandbox-cash-in-accepted-01'`).Scan(&legs); err != nil ||
		legs != "customer_wallet_liability:credit:17,funding_clearing:debit:14,platform_cash_in_provider_fee_expense:debit:3" {
		t.Fatalf("provider gross/net/fee posting=%q err=%v", legs, err)
	}
	assertJournal(1)
	assertBalance("58")
	t.Run("sandbox fee posting and reversal command", func(t *testing.T) {
		tx, err := sandbox.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		const ref = "fee-reversal-proof"
		for _, step := range []struct{ query, want string }{
			{"SELECT wlt.apply_sandbox_wallet_funding('fee-reversal-proof','core-fee-sandbox',17,0,'customer','PREPARE_PROVIDER',NULL)", "PREPARED"},
			{"SELECT wlt.apply_sandbox_wallet_funding('fee-reversal-proof','core-fee-sandbox',17,3,'customer','POST_PROVIDER',NULL)", "POSTED"},
			{"SELECT wlt.apply_sandbox_wallet_funding('fee-reversal-proof','core-fee-sandbox',17,3,'customer','POST_PROVIDER',NULL)", "REPLAYED"},
			{"SELECT wlt.apply_sandbox_wallet_funding('fee-reversal-proof','core-fee-sandbox',17,4,'customer','POST_PROVIDER',NULL)", "CONFLICT"},
			{"SELECT wlt.reverse_sandbox_wallet_funding('fee-reversal-proof','core-fee-sandbox','customer')", "REVERSED"},
			{"SELECT wlt.reverse_sandbox_wallet_funding('fee-reversal-proof','core-fee-sandbox','customer')", "REPLAYED"},
		} {
			var state string
			if err := tx.QueryRowContext(ctx, step.query).Scan(&state); err != nil || state != step.want {
				t.Fatalf("fee command outcome=%q want=%q err=%v", state, step.want, err)
			}
		}
		if err := tx.Rollback(); err != nil {
			t.Fatal(err)
		}
		var count int
		if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE provider_reference=$1", ref).Scan(&count); err != nil || count != 0 {
			t.Fatalf("fee proof fixture survived rollback: %d %v", count, err)
		}
	})

	// Outage after a committed but lost receipt must neither invent success
	// nor create another journal when the original provider becomes available.
	unknown()
	status(reference, "17", "POSTED")
	assertJournal(1)
	assertBalance("58")
	var recovered strings.Builder
	if err := run(customerToken, reference, "17", &recovered); err != nil || recovered.String() != "REPLAYED\n" {
		t.Fatalf("same-reference provider recovery failed: %q %v", recovered.String(), err)
	}

	// Reconfirm the original observed expiry after provider evidence, and
	// the exact current actor after the transaction (also on durable replay).
	for _, tc := range []struct {
		name     string
		failAt   int32
		status   int
		switched bool
	}{
		{"revoked-after-commit", 6, http.StatusUnauthorized, false},
		{"replaced-after-commit", 6, http.StatusOK, true},
		{"outage-after-commit", 6, http.StatusServiceUnavailable, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			faulty, calls := sandboxFaultIdentity(t, customerToken, func(n int32) (string, time.Time, int) {
				actor := "wallet-two"
				status := http.StatusOK
				if n >= tc.failAt {
					status = tc.status
					if tc.switched {
						actor = "wallet-one"
					}
				}
				return actor, time.Date(2099, 1, 1, 0, 0, 0, 0, time.UTC), status
			})
			defer faulty.Close()
			var output strings.Builder
			err := runSandboxFunding(ctx, "verify-sandbox-provider-funding", []string{reference, "17"}, strings.NewReader(customerToken+"\n"), &output, func(key string) string {
				if key == "WLT_IDENTITY_ORIGIN" {
					return faulty.URL
				}
				return env[key]
			})
			if err == nil || !strings.Contains(err.Error(), "unconfirmed") || output.Len() != 0 || calls.Load() != tc.failAt {
				t.Errorf("provider authority released or misclassified receipt: calls=%d output=%q err=%v", calls.Load(), output.String(), err)
			}
			assertJournal(1)
		})
	}
	t.Run("provider-denial-requires-current-authority", func(t *testing.T) {
		faulty, calls := sandboxFaultIdentity(t, customerToken, func(n int32) (string, time.Time, int) {
			status := http.StatusOK
			if n >= 4 {
				status = http.StatusUnauthorized
			}
			return "wallet-two", time.Date(2099, 1, 1, 0, 0, 0, 0, time.UTC), status
		})
		defer faulty.Close()
		var output strings.Builder
		err := runSandboxFunding(ctx, "verify-sandbox-provider-funding", []string{"cash-in-pending-01", "11"}, strings.NewReader(customerToken+"\n"), &output, func(key string) string {
			if key == "WLT_IDENTITY_ORIGIN" {
				return faulty.URL
			}
			return env[key]
		})
		if err == nil || !strings.Contains(err.Error(), "current session for the requested wallet role") || output.Len() != 0 || calls.Load() != 4 {
			t.Errorf("provider refusal escaped current authority: calls=%d output=%q err=%v", calls.Load(), output.String(), err)
		}
		assertJournal(1)
	})
	t.Run("initial-expiry-cannot-be-extended", func(t *testing.T) {
		faulty, calls := sandboxFaultIdentity(t, customerToken, func(n int32) (string, time.Time, int) {
			expires := time.Date(2099, 1, 1, 0, 0, 0, 0, time.UTC)
			if n == 1 {
				expires = time.Now().Add(time.Second)
			}
			return "wallet-two", expires, http.StatusOK
		})
		defer faulty.Close()
		setProviderDelay(t, ctx, 1400)
		defer setProviderDelay(t, ctx, 0)
		var output strings.Builder
		err := runSandboxFunding(ctx, "verify-sandbox-provider-funding", []string{reference, "17"}, strings.NewReader(customerToken+"\n"), &output, func(key string) string {
			if key == "WLT_IDENTITY_ORIGIN" {
				return faulty.URL
			}
			return env[key]
		})
		if err == nil || !strings.Contains(err.Error(), "current session for the requested wallet role") || output.Len() != 0 || calls.Load() != 3 {
			t.Errorf("provider extended original session lifetime: calls=%d output=%q err=%v", calls.Load(), output.String(), err)
		}
		assertJournal(1)
	})

	var count, unbalanced int
	if err := owner.QueryRowContext(ctx, `SELECT count(*),
		count(*) FILTER (WHERE legs <> 3 OR net <> 0)
		FROM (
			SELECT j.funding_id, count(e.*) AS legs,
				sum(CASE e.side WHEN 'debit' THEN e.amount_yer ELSE -e.amount_yer END) AS net
			FROM wlt.wallet_funding_journal j
			JOIN wlt.wallet_funding_entries e ON e.funding_id=j.funding_id
			WHERE j.provider_reference LIKE 'cash-in-%'
			GROUP BY j.funding_id
		) checks`).Scan(&count, &unbalanced); err != nil || count != 1 || unbalanced != 0 {
		t.Fatalf("synthetic provider posting count=%d unbalanced=%d err=%v", count, unbalanced, err)
	}
	assertIntent(reference, 17, 1)
	assertJournal(1)
	assertBalance("58")
	history := string(readWallet(t, ctx, walletOrigin, customerToken, "/v1/wallets/me/transactions", 200))
	if strings.Count(history, `"fundingId":"sandbox-cash-in-accepted-01"`) != 1 {
		t.Fatalf("provider confirmation not present once in Customer history: %s", history)
	}
	t.Logf("WLT_WIREMOCK_RECOVERY_PASS reference=%s credit=17 YER lost_receipt=1 concurrent_replays=%d journal=1 balance=58", reference, replayed)
}
