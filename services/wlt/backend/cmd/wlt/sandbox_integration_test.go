package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	wltowner "github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
)

// Faults occur at the real HTTP session boundary; the existing native command
// and its actual isolated PostgreSQL journal remain unchanged by the fixture.
func sandboxFaultIdentity(t *testing.T, token string, observe func(int32) (string, time.Time, int)) (*httptest.Server, *atomic.Int32) {
	t.Helper()
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/sessions/current" || r.Header.Get("Authorization") != "Bearer "+token {
			t.Errorf("unexpected sandbox authority request: %s %s", r.Method, r.URL.Path)
		}
		actor, expiry, status := observe(calls.Add(1))
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if status != http.StatusOK {
			code := "OWNER_UNAVAILABLE"
			if status == http.StatusUnauthorized {
				code = "UNAUTHORIZED"
				w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
			}
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": code})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"actorId": actor, "role": "customer", "sessionExpiresAt": expiry.Format(time.RFC3339Nano)})
	}))
	return server, &calls
}

func testSandboxFunding(t *testing.T, ctx context.Context, reader, owner, identityDB *sql.DB,
	sandboxDSN, identity, wallet, revoked, customer, other, merchant string,
) {
	t.Helper()
	env := map[string]string{
		"BTHWANI_ISOLATED_TEST_MODE": "true",
		"WLT_SANDBOX_DATABASE_URL":   sandboxDSN,
		"WLT_IDENTITY_ORIGIN":        identity,
	}
	run := func(token, reference, amount string, output io.Writer) error {
		return runSandboxFunding(ctx, "post-sandbox-funding", []string{reference, amount}, strings.NewReader(token+"\r\n"), output,
			func(key string) string { return env[key] })
	}
	reverse := func(token, reference string, output io.Writer) error {
		return runSandboxFunding(ctx, "reverse-sandbox-funding", []string{reference}, strings.NewReader(token+"\r\n"), output,
			func(key string) string { return env[key] })
	}
	status := func(token, reference, amount, kind, want string) {
		t.Helper()
		var out strings.Builder
		err := runSandboxFunding(ctx, "read-sandbox-funding-status", []string{reference, amount, kind}, strings.NewReader(token+"\n"), &out, func(key string) string { return env[key] })
		if (want == "" && (err == nil || out.Len() != 0)) || (want != "" && (err != nil || out.String() != want+"\n")) {
			t.Fatalf("funding status %s: got %q %v want %q", reference, out.String(), err, want)
		}
	}
	// Exercise the command's externally observable receipt, including denials,
	// with the same operation identity and the real owner database.
	fault := func(command string, args []string, failAt int32, status int, switched bool, expected string) {
		t.Helper()
		owner, reads := sandboxFaultIdentity(t, customer, func(call int32) (string, time.Time, int) {
			actor := "wallet-two"
			observed := http.StatusOK
			if call >= failAt {
				observed = status
				if switched {
					actor = "wallet-one"
				}
			}
			return actor, time.Date(2099, 1, 1, 0, 0, 0, 0, time.UTC), observed
		})
		defer owner.Close()
		var out strings.Builder
		err := runSandboxFunding(ctx, command, args, strings.NewReader(customer+"\n"), &out, func(key string) string {
			if key == "WLT_IDENTITY_ORIGIN" {
				return owner.URL
			}
			return env[key]
		})
		if err == nil || !strings.Contains(err.Error(), expected) || out.Len() != 0 || reads.Load() != failAt {
			t.Errorf("sandbox authority released or misclassified result: command=%s calls=%d stdout=%q err=%v expected=%q", command, reads.Load(), out.String(), err, expected)
		}
	}

	command := "SELECT wlt.apply_sandbox_wallet_funding('denied-command', 'wallet-two', 9, 0, 'customer', 'POST_SYNTHETIC',NULL)"
	_, err := reader.ExecContext(ctx, command)
	assertSQLState(t, err, "42501")
	_, err = reader.ExecContext(ctx, "SELECT wlt.read_sandbox_funding_status('denied-command','wallet-two',9,'customer','SYNTHETIC')")
	assertSQLState(t, err, "42501")
	status(customer, "missing-credit", "9", "SYNTHETIC", "UNAVAILABLE")
	sandbox := openTestDB(t, sandboxDSN)
	_, err = sandbox.ExecContext(ctx, "SELECT provider_reference FROM wlt.wallet_funding_journal")
	assertSQLState(t, err, "42501")
	_, err = sandbox.ExecContext(ctx, "UPDATE wlt.wallet_funding_journal SET amount_yer = 9")
	assertSQLState(t, err, "42501")

	// A valid Customer session cannot excuse an invalid owner catalog.
	assertDeniedWithoutPosting := func(t *testing.T, reference string) {
		t.Helper()
		if err := run(customer, reference, "9", io.Discard); err == nil ||
			!strings.Contains(err.Error(), "database role is not admitted") {
			t.Fatalf("command accepted catalog drift or failed for another reason: %v", err)
		}
		var count int
		if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE provider_reference=$1", reference).Scan(&count); err != nil || count != 0 {
			t.Fatalf("denied sandbox command changed the journal: count=%d err=%v", count, err)
		}
	}
	t.Run("sandbox ownership outside WLT schema", func(t *testing.T) {
		remove := createFixtureOwnedObject(t, ctx, sandbox)
		if err := wltowner.VerifyRuntimeAdmission(ctx, reader); err == nil {
			t.Error("serving admitted an unsafe synthetic role")
		}
		assertDeniedWithoutPosting(t, "sandbox-owned-object")
		remove()
		if err := wltowner.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored catalog refused", err)
		}
	})
	t.Run("sandbox requires immutable journal", func(t *testing.T) {
		executeFixture(t, ctx, owner, "ALTER TABLE wlt.wallet_funding_journal DISABLE TRIGGER wallet_funding_immutable")
		defer executeFixture(t, ctx, owner, "ALTER TABLE wlt.wallet_funding_journal ENABLE TRIGGER wallet_funding_immutable")
		assertDeniedWithoutPosting(t, "sandbox-disabled-guard")
	})

	t.Run("catalog drift during final authority check rolls back", func(t *testing.T) {
		commandCtx, cancel := context.WithCancel(ctx)
		defer cancel()
		observing := make(chan struct{})
		resume := make(chan struct{}, 1)
		defer close(resume)
		peer, reads := sandboxFaultIdentity(t, customer, func(call int32) (string, time.Time, int) {
			if call == 2 {
				close(observing)
				select {
				case <-resume:
				case <-commandCtx.Done():
					return "", time.Time{}, http.StatusServiceUnavailable
				}
			}
			return "wallet-two", time.Date(2099, 1, 1, 0, 0, 0, 0, time.UTC), http.StatusOK
		})
		defer func() {
			cancel()
			peer.Close()
		}()
		const reference = "sandbox-inflight-catalog"
		var out strings.Builder
		finished := make(chan error, 1)
		go func() {
			finished <- runSandboxFunding(commandCtx, "post-sandbox-funding", []string{reference, "9"}, strings.NewReader(customer+"\n"), &out, func(key string) string {
				if key == "WLT_IDENTITY_ORIGIN" {
					return peer.URL
				}
				return env[key]
			})
		}()
		select {
		case <-observing:
		case err := <-finished:
			t.Fatalf("command did not reach final authority observation: %v", err)
		case <-commandCtx.Done():
			t.Fatal("final authority observation unavailable")
		}
		remove := createFixtureOwnedObject(t, commandCtx, sandbox)
		resume <- struct{}{}
		select {
		case err := <-finished:
			if err == nil || !strings.Contains(err.Error(), "database role is not admitted") || out.Len() != 0 || reads.Load() != 2 {
				t.Fatalf("in-flight catalog drift not rejected: %v; receipt=%q; reads=%d", err, out.String(), reads.Load())
			}
		case <-commandCtx.Done():
			t.Fatal("catalog-drift transaction did not resolve")
		}
		remove()
		var count int
		if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE provider_reference=$1", reference).Scan(&count); err != nil || count != 0 {
			t.Fatalf("in-flight catalog drift changed the journal: count=%d err=%v", count, err)
		}
		if err := wltowner.VerifyRuntimeAdmission(ctx, reader); err != nil {
			t.Fatal("restored owner catalog refused", err)
		}
	})

	// The command must refuse excess authority even when the synthetic
	// session and DSN are valid. Only the disposable fixture owner changes ACLs.
	for _, tc := range []struct{ name, grant, revoke string }{
		{"private journal read",
			"GRANT SELECT (provider_reference) ON wlt.wallet_funding_journal TO bthwani_wlt_sandbox",
			"REVOKE SELECT (provider_reference) ON wlt.wallet_funding_journal FROM bthwani_wlt_sandbox"},
		{"unrelated allocation command",
			"GRANT EXECUTE ON FUNCTION wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint) TO bthwani_wlt_sandbox",
			"REVOKE EXECUTE ON FUNCTION wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint) FROM bthwani_wlt_sandbox"},
		{"schema creation",
			"GRANT CREATE ON SCHEMA wlt TO bthwani_wlt_sandbox",
			"REVOKE CREATE ON SCHEMA wlt FROM bthwani_wlt_sandbox"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			executeFixture(t, ctx, owner, tc.grant)
			defer executeFixture(t, ctx, owner, tc.revoke)
			assertDeniedWithoutPosting(t, "excess-authority-credit")
		})
	}

	for _, input := range []struct{ token, reference, amount string }{
		{revoked, "revoked-session", "9"}, {merchant, "wrong-role", "9"},
		{"invalid", "invalid-session", "9"}, {customer, "invalid-reference!", "9"},
		{customer, "zero-amount", "0"}, {customer, "decimal-amount", "9.5"},
	} {
		if err := run(input.token, input.reference, input.amount, io.Discard); err == nil {
			t.Fatalf("invalid sandbox command succeeded for %s", input.reference)
		}
	}

	// Start an older transaction before the competing commands claim the
	// intent. Its replay must not manufacture an earlier journal instant.
	older, err := sandbox.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		t.Fatal(err)
	}
	defer older.Rollback()
	var olderStart string
	if err := older.QueryRowContext(ctx, "SELECT transaction_timestamp()::text").Scan(&olderStart); err != nil {
		t.Fatal(err)
	}

	const attempts = 8
	results := make(chan string, attempts)
	var group sync.WaitGroup
	for range attempts {
		group.Go(func() {
			var out strings.Builder
			if err := run(customer, "concurrent-credit", "7", &out); err != nil {
				t.Errorf("concurrent sandbox command failed: %v", err)
			}
			results <- strings.TrimSpace(out.String())
		})
	}
	group.Wait()
	close(results)
	postings := 0
	for result := range results {
		switch result {
		case "POSTED":
			postings++
		case "REPLAYED":
		default:
			t.Errorf("unconfirmed concurrent result: %q", result)
		}
	}
	if postings != 1 {
		t.Fatalf("expected one posting, got %d", postings)
	}
	var newer bool
	if err := owner.QueryRowContext(ctx, "SELECT recorded_at > $1::timestamptz FROM wlt.funding_intents WHERE intent_id='sandbox-concurrent-credit'", olderStart).Scan(&newer); err != nil || !newer {
		t.Fatalf("older transaction fixture: %v %v", newer, err)
	}
	var receipt string
	if err := older.QueryRowContext(ctx, "SELECT wlt.apply_sandbox_wallet_funding('concurrent-credit','wallet-two',7,0,'customer','POST_SYNTHETIC',NULL)").Scan(&receipt); err != nil || receipt != "REPLAYED" {
		t.Fatalf("older transaction replay: %q %v", receipt, err)
	}
	if err := older.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := sandbox.QueryRowContext(ctx, "SELECT wlt.apply_sandbox_wallet_funding('concurrent-credit','wallet-two',7,0,'customer','PREPARE_PROVIDER',NULL)").Scan(&receipt); err != nil || receipt != "CONFLICT" {
		t.Fatalf("source substitution: %q %v", receipt, err)
	}
	var count int
	if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE funding_id='sandbox-concurrent-credit'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("single posting: %d %v", count, err)
	}
	status(customer, "concurrent-credit", "7", "SYNTHETIC", "POSTED")
	status(other, "concurrent-credit", "7", "SYNTHETIC", "UNAVAILABLE")
	status(customer, "concurrent-credit", "8", "SYNTHETIC", "")
	status(customer, "concurrent-credit", "7", "PROVIDER", "")
	status(revoked, "concurrent-credit", "7", "SYNTHETIC", "")
	status(merchant, "concurrent-credit", "7", "SYNTHETIC", "")
	fault("read-sandbox-funding-status", []string{"concurrent-credit", "7", "SYNTHETIC"}, 2, http.StatusUnauthorized, false, "current session for the requested wallet role")
	fault("read-sandbox-funding-status", []string{"concurrent-credit", "7", "SYNTHETIC"}, 3, http.StatusUnauthorized, false, "unconfirmed")
	t.Log("WLT_FUNDING_INTENT_CONCURRENCY_PASS older_transaction_replay=true source_substitution_denied=true one_posting=true")
	for _, input := range []struct{ token, amount string }{{other, "7"}, {customer, "8"}} {
		if err := run(input.token, "concurrent-credit", input.amount, io.Discard); err == nil ||
			!strings.Contains(err.Error(), "conflicts") {
			t.Fatal("different actor or amount reused a posted reference")
		}
	}

	// A current session must be rechecked even on a business denial, and a
	// committed posting must not release its receipt after session loss.
	fault("post-sandbox-funding", []string{"concurrent-credit", "8"}, 2, http.StatusUnauthorized, false, "current session for the requested wallet role")
	fault("reverse-sandbox-funding", []string{"missing-credit"}, 2, http.StatusUnauthorized, false, "current session for the requested wallet role")
	fault("post-sandbox-funding", []string{"revoked-before-post", "9"}, 2, http.StatusUnauthorized, false, "current session for the requested wallet role")
	var authorityCount int
	if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE provider_reference='revoked-before-post'").Scan(&authorityCount); err != nil || authorityCount != 0 {
		t.Fatalf("revoked precommit changed durable journal: %d %v", authorityCount, err)
	}
	fault("post-sandbox-funding", []string{"interrupted-credit", "9"}, 3, http.StatusUnauthorized, false, "unconfirmed")
	if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE funding_id='sandbox-interrupted-credit' AND actor_id='wallet-two' AND amount_yer=9").Scan(&authorityCount); err != nil || authorityCount != 1 {
		t.Fatalf("postcommit unknown must preserve one credit: %d %v", authorityCount, err)
	}
	fault("post-sandbox-funding", []string{"interrupted-credit", "9"}, 3, http.StatusOK, true, "unconfirmed")
	fault("post-sandbox-funding", []string{"interrupted-credit", "9"}, 3, http.StatusServiceUnavailable, false, "unconfirmed")

	if err := run(customer, "interrupted-credit", "9", lostConfirmation{}); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("expected lost result delivery, got %v", err)
	}
	if err := run(customer, "interrupted-credit", "9", shortSandboxConfirmation{}); !errors.Is(err, io.ErrShortWrite) || !strings.Contains(err.Error(), "unconfirmed") {
		t.Fatalf("short receipt must remain unconfirmed: %v", err)
	}
	var replay strings.Builder
	if err := run(customer, "interrupted-credit", "9", &replay); err != nil || replay.String() != "REPLAYED\n" {
		t.Fatalf("recovery did not read the earlier posting: %q %v", replay.String(), err)
	}

	body := readWallet(t, ctx, wallet, customer, "/v1/wallets/me", 200)
	var balance map[string]string
	if err := json.Unmarshal(body, &balance); err != nil || balance["balanceYer"] != "57" {
		t.Fatalf("unexpected owner balance after sandbox funding: %s", body)
	}
	history := string(readWallet(t, ctx, wallet, customer, "/v1/wallets/me/transactions", 200))
	for _, id := range []string{"sandbox-concurrent-credit", "sandbox-interrupted-credit"} {
		if strings.Count(history, id) != 1 {
			t.Fatalf("expected exactly one posted entry for %s", id)
		}
	}
	body = readWallet(t, ctx, wallet, other, "/v1/wallets/me/transactions", 200)
	if strings.Contains(string(body), "sandbox-") {
		t.Fatal("another Customer received sandbox postings")
	}

	_, err = reader.ExecContext(ctx, "SELECT wlt.reverse_sandbox_wallet_funding('interrupted-credit', 'wallet-two', 'customer')")
	assertSQLState(t, err, "42501")
	for _, invalid := range []struct{ token, reference string }{
		{other, "interrupted-credit"}, {merchant, "interrupted-credit"}, {revoked, "interrupted-credit"},
		{customer, "missing-credit"}, {customer, "invalid-reference!"},
	} {
		if err := reverse(invalid.token, invalid.reference, io.Discard); err == nil {
			t.Fatal("invalid or out-of-scope reversal succeeded")
		}
	}

	_, err = owner.ExecContext(ctx, `INSERT INTO wlt.wallet_funding_journal
		(funding_id, actor_id, beneficiary_role, provider_id, provider_reference, amount_yer, provider_fee_yer, reverses_funding_id)
		VALUES ('reversal-invalid', 'wallet-two', 'customer', 'sandbox-reversal', 'interrupted-credit', 8, 0, 'sandbox-interrupted-credit')`)
	assertSQLState(t, err, "23514")

	// A real existing sandbox credit must not be reversed while its balance is held.
	var reservation string
	if err = owner.QueryRowContext(ctx, "SELECT wlt.allocate_order_payment($1,$2,$3,$4,$5,$6,$7)", "checkout-reversal-guard", "wallet-two", "store-a", strings.Repeat("b", 64), "WALLET", int64(57), int64(57)).Scan(&reservation); err != nil || reservation != "ALLOCATED" {
		t.Fatalf("reserve before reversal %s %v", reservation, err)
	}
	const allocationPath = "/v1/wallets/me/order-payment-allocations/checkout-reversal-guard"
	body = readWallet(t, ctx, wallet, customer, allocationPath, 200)
	if !strings.Contains(string(body), `"state":"ALLOCATED"`) || !strings.Contains(string(body), `"walletYer":"57"`) {
		t.Fatalf("held allocation readback: %s", body)
	}
	body = readWallet(t, ctx, wallet, other, allocationPath, 200)
	if !strings.Contains(string(body), `"allocation":null`) {
		t.Fatalf("another actor read held allocation: %s", body)
	}
	// A held amount remains in posted funding but must disappear from available funding.
	body = readWallet(t, ctx, wallet, customer, "/v1/wallets/me", 200)
	if err := json.Unmarshal(body, &balance); err != nil || balance["balanceYer"] != "57" || balance["availableYer"] != "0" {
		t.Fatalf("held funds must not be available: %s", body)
	}
	var otherBalance map[string]string
	body = readWallet(t, ctx, wallet, other, "/v1/wallets/me", 200)
	if err := json.Unmarshal(body, &otherBalance); err != nil || otherBalance["availableYer"] != "0" || otherBalance["actorId"] != "wallet-empty" {
		t.Fatalf("other customer's funding changed or leaked: %s", body)
	}
	if err = reverse(customer, "interrupted-credit", io.Discard); err == nil {
		t.Fatal("reversed reserved funding")
	}
	var heldBalance string
	if err = owner.QueryRowContext(ctx, "SELECT balance_yer::text FROM wlt.customer_wallet_balances WHERE actor_id='wallet-two'").Scan(&heldBalance); err != nil || heldBalance != "57" {
		t.Fatalf("guard changed posted balance %s %v", heldBalance, err)
	}
	if err = owner.QueryRowContext(ctx, "SELECT wlt.release_order_payment($1,$2,$3,$4)", "checkout-reversal-guard", "wallet-two", "release-reversal-guard", "synthetic cancellation").Scan(&reservation); err != nil || reservation != "RELEASED" {
		t.Fatalf("release before reversal %s %v", reservation, err)
	}
	body = readWallet(t, ctx, wallet, customer, allocationPath, 200)
	if !strings.Contains(string(body), `"state":"RELEASED"`) {
		t.Fatalf("released allocation readback: %s", body)
	}
	body = readWallet(t, ctx, wallet, customer, "/v1/wallets/me", 200)
	if err := json.Unmarshal(body, &balance); err != nil || balance["balanceYer"] != "57" || balance["availableYer"] != "57" {
		t.Fatalf("released funds must be available again: %s", body)
	}
	fault("reverse-sandbox-funding", []string{"interrupted-credit"}, 3, http.StatusUnauthorized, false, "unconfirmed")
	if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.wallet_funding_journal WHERE funding_id='sandbox_reversal-interrupted-credit' AND reverses_funding_id='sandbox-interrupted-credit'").Scan(&authorityCount); err != nil || authorityCount != 1 {
		t.Fatalf("postcommit unknown must preserve one reversal: %d %v", authorityCount, err)
	}
	status(customer, "interrupted-credit", "9", "SYNTHETIC", "REVERSED")
	fault("reverse-sandbox-funding", []string{"interrupted-credit"}, 3, http.StatusOK, true, "unconfirmed")
	fault("reverse-sandbox-funding", []string{"interrupted-credit"}, 3, http.StatusServiceUnavailable, false, "unconfirmed")

	if err := reverse(customer, "interrupted-credit", lostConfirmation{}); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("expected lost reversal confirmation, got %v", err)
	}
	replay.Reset()
	if err := reverse(customer, "interrupted-credit", &replay); err != nil || replay.String() != "REPLAYED\n" {
		t.Fatalf("reversal recovery failed: %q %v", replay.String(), err)
	}

	reversals := make(chan string, attempts)
	for range attempts {
		group.Go(func() {
			var out strings.Builder
			if err := reverse(customer, "concurrent-credit", &out); err != nil {
				t.Errorf("concurrent reversal failed: %v", err)
			}
			reversals <- strings.TrimSpace(out.String())
		})
	}
	group.Wait()
	close(reversals)
	reversed := 0
	for result := range reversals {
		switch result {
		case "REVERSED":
			reversed++
		case "REPLAYED":
		default:
			t.Errorf("unexpected reversal outcome %q", result)
		}
	}
	if reversed != 1 {
		t.Fatalf("expected one concurrent reversal, got %d", reversed)
	}

	body = readWallet(t, ctx, wallet, customer, "/v1/wallets/me", 200)
	if err := json.Unmarshal(body, &balance); err != nil || balance["balanceYer"] != "41" {
		t.Fatalf("sandbox reversals did not offset the credits exactly once: %s", body)
	}
	history = string(readWallet(t, ctx, wallet, customer, "/v1/wallets/me/transactions", 200))
	for _, reference := range []string{"concurrent-credit", "interrupted-credit"} {
		if strings.Count(history, `"reversesFundingId":"sandbox-`+reference+`"`) != 1 ||
			strings.Count(history, `"fundingId":"sandbox-`+reference+`"`) != 1 {
			t.Fatalf("history must contain the reversal and original %s exactly once", reference)
		}
	}
	body = readWallet(t, ctx, wallet, other, "/v1/wallets/me/transactions", 200)
	if strings.Contains(string(body), "reversesFundingId") {
		t.Fatal("another Customer received the sandbox reversal")
	}
	var reversedEntries int
	if err := owner.QueryRowContext(ctx, `SELECT count(*) FROM wlt.wallet_funding_entries
		WHERE funding_id = 'sandbox_reversal-interrupted-credit' AND amount_yer = 9 AND currency = 'YER'
		  AND ((account = 'customer_wallet_liability' AND side = 'debit')
		    OR (account = 'funding_clearing' AND side = 'credit'))`).Scan(&reversedEntries); err != nil || reversedEntries != 2 {
		t.Fatalf("reversal did not post the two opposite legs: %d %v", reversedEntries, err)
	}

	lock, err := owner.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback()
	// SHARE permits the catalog's AccessShareLock but blocks the actual
	// INSERT's RowExclusiveLock, so revocation follows the admitted write wait.
	if _, err := lock.ExecContext(ctx, "LOCK TABLE wlt.wallet_funding_journal IN SHARE MODE"); err != nil {
		t.Fatal(err)
	}
	done := blockedWalletOperation(t, ctx, sandbox, lock, "wlt.apply_sandbox_wallet_funding", func(operationCtx context.Context) error {
		return runSandboxFunding(operationCtx, "post-sandbox-funding", []string{"revoked-in-flight", "9"}, strings.NewReader(other+"\r\n"), io.Discard,
			func(key string) string { return env[key] })
	})
	executeFixture(t, ctx, identityDB, "UPDATE identity_test_wlt.auth_sessions SET revoked_at=now() WHERE actor_id='wallet-empty'")
	if err := lock.Rollback(); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("a revocation during the write allowed a sandbox credit")
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	var posted bool
	if err := owner.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM wlt.wallet_funding_journal WHERE funding_id='sandbox-revoked-in-flight')`).Scan(&posted); err != nil || posted {
		t.Fatalf("in-flight revocation did not prevent durable credit: %t %v", posted, err)
	}
	t.Run("confirmed synthetic provider funding only", func(t *testing.T) {
		testVerifiedSandboxProviderFunding(t, ctx, owner, sandboxDSN, identity, wallet, customer, revoked, merchant)
	})
	if !t.Failed() {
		t.Log("WLT sandbox funding, reversal and provider-confirmed credit: Identity binding, least privilege, concurrency, lost confirmations and durable HTTP readback passed")
	}
}

// Fault injection for an incomplete CLI delivery, not a replacement writer.
type shortSandboxConfirmation struct{}

func (shortSandboxConfirmation) Write(p []byte) (int, error) { return len(p) - 1, nil }

type lostConfirmation struct{}

func (lostConfirmation) Write([]byte) (int, error) { return 0, io.ErrClosedPipe }

func verifyCaptainPersonalFunding(t *testing.T, ctx context.Context, owner, reader *sql.DB, sandboxDSN, identityOrigin, walletOrigin, customer, captain string) {
	t.Helper()
	env := map[string]string{
		"BTHWANI_ISOLATED_TEST_MODE": "true",
		"WLT_SANDBOX_DATABASE_URL":   sandboxDSN,
		"WLT_IDENTITY_ORIGIN":        identityOrigin,
	}
	run := func(command, token string, args ...string) (string, error) {
		var out strings.Builder
		err := runSandboxFunding(ctx, command, args, strings.NewReader(token+"\n"), &out,
			func(key string) string { return env[key] })
		return strings.TrimSpace(out.String()), err
	}
	before := string(readWallet(t, ctx, walletOrigin, customer, "/v1/wallets/me", 200))
	beforeHistory := string(readWallet(t, ctx, walletOrigin, customer, "/v1/wallets/me/transactions", 200))
	readWallet(t, ctx, walletOrigin, captain, "/v1/wallets/me", 403)
	readWallet(t, ctx, walletOrigin, customer, "/v1/captains/me/personal-funding", 403)
	const historyPath = "/v1/captains/me/personal-funding/transactions"
	readWallet(t, ctx, walletOrigin, captain, "/v1/wallets/me/transactions", 403)
	readWallet(t, ctx, walletOrigin, customer, historyPath, 403)
	readWallet(t, ctx, walletOrigin, captain, historyPath+"?actorId=wallet-one", 400)
	readWallet(t, ctx, walletOrigin, captain, historyPath+"?cursor=invalid", 400)
	if got := string(readWallet(t, ctx, walletOrigin, captain, historyPath, 200)); !strings.Contains(got, `"items":[]`) {
		t.Fatalf("Captain initially has foreign funding history: %s", got)
	}
	readWallet(t, ctx, walletOrigin, captain, "/v1/captains/me/personal-funding?actorId=wallet-one", 400)
	const ref = "captain-personal-proof"
	for _, denied := range []struct{ command, token string }{
		{"post-sandbox-captain-funding", customer},
		{"post-sandbox-funding", captain},
	} {
		if got, err := run(denied.command, denied.token, ref, "100"); err == nil || got != "" {
			t.Fatalf("wrong role obtained a funding receipt: %q %v", got, err)
		}
	}
	const attempts = 4
	results := make(chan string, attempts)
	var group sync.WaitGroup
	for range attempts {
		group.Go(func() {
			got, err := run("post-sandbox-captain-funding", captain, ref, "100")
			if err != nil {
				t.Errorf("concurrent Captain posting: %v", err)
			}
			results <- got
		})
	}
	group.Wait()
	close(results)
	posted := 0
	for got := range results {
		switch got {
		case "POSTED":
			posted++
		case "REPLAYED":
		default:
			t.Errorf("unexpected Captain posting outcome %q", got)
		}
	}
	if posted != 1 {
		t.Fatalf("Captain posting winners=%d", posted)
	}
	checkBalance := func(want string) {
		t.Helper()
		var balance string
		if err := owner.QueryRowContext(ctx, "SELECT balance_yer::text FROM wlt.captain_personal_funding_balances WHERE actor_id='wallet-two'").Scan(&balance); err != nil || balance != want {
			t.Fatalf("Captain personal balance=%q want=%s err=%v", balance, want, err)
		}
	}
	checkBalance("100")
	if got := string(readWallet(t, ctx, walletOrigin, captain, "/v1/captains/me/personal-funding", 200)); !strings.Contains(got, `"actorId":"wallet-two"`) || !strings.Contains(got, `"postedPersonalFundingYer":"100"`) || strings.Contains(got, "available") {
		t.Fatalf("Captain personal funding HTTP result=%s", got)
	}
	var legs string
	if err := owner.QueryRowContext(ctx, `SELECT string_agg(account||':'||side||':'||amount_yer, ',' ORDER BY account)
		FROM wlt.wallet_funding_entries WHERE funding_id='sandbox-captain-personal-proof'`).Scan(&legs); err != nil ||
		legs != "captain_personal_funding_liability:credit:100,funding_clearing:debit:100" {
		t.Fatalf("Captain funding legs=%q err=%v", legs, err)
	}
	for _, denied := range []struct {
		command, token string
		args           []string
	}{
		{"post-sandbox-funding", customer, []string{ref, "100"}},
		{"post-sandbox-captain-funding", captain, []string{ref, "101"}},
		{"reverse-sandbox-funding", customer, []string{ref}},
		{"reverse-sandbox-captain-funding", captain, []string{"cash-in-accepted-01"}},
	} {
		if got, err := run(denied.command, denied.token, denied.args...); err == nil || got != "" {
			t.Fatalf("cross-role or mismatched command obtained a receipt: %q %v", got, err)
		}
	}
	// Exercise the actual core trigger: even the fixture owner cannot reverse
	// the Captain posting into the same actor's Customer liability.
	_, err := owner.ExecContext(ctx, `INSERT INTO wlt.wallet_funding_journal
		(funding_id,actor_id,beneficiary_role,provider_id,provider_reference,amount_yer,provider_fee_yer,reverses_funding_id)
		VALUES ('wrong-role-reversal','wallet-two','customer','sandbox-reversal','captain-personal-proof',100,0,'sandbox-captain-personal-proof')`)
	assertSQLState(t, err, "23514")
	for _, want := range []string{"REVERSED", "REPLAYED"} {
		if got, err := run("reverse-sandbox-captain-funding", captain, ref); err != nil || got != want {
			t.Fatalf("Captain reversal=%q want=%q err=%v", got, want, err)
		}
	}
	checkBalance("0")
	if got, err := run("post-sandbox-captain-funding", captain, "captain-personal-retained", "29"); err != nil || got != "POSTED" {
		t.Fatalf("second Captain posting=%q err=%v", got, err)
	}
	checkBalance("29")
	var history struct {
		ActorID  string
		Currency string
		Items    []struct {
			FundingID         string
			AmountYer         string
			PostedAt          time.Time
			ReversesFundingID string
		}
		HasMore    bool
		NextCursor *string
	}
	raw := readWallet(t, ctx, walletOrigin, captain, historyPath, 200)
	if err := json.Unmarshal(raw, &history); err != nil || history.ActorID != "wallet-two" || history.Currency != "YER" ||
		len(history.Items) != 3 || history.HasMore || history.NextCursor != nil {
		t.Fatalf("Captain exact own history invalid: %s, %v", raw, err)
	}
	want := map[string]string{"sandbox-captain-personal-proof": "100", "sandbox_reversal-captain-personal-proof": "100", "sandbox-captain-personal-retained": "29"}
	for _, item := range history.Items {
		if want[item.FundingID] != item.AmountYer || (item.FundingID == "sandbox_reversal-captain-personal-proof" && item.ReversesFundingID != "sandbox-captain-personal-proof") {
			t.Fatalf("foreign or invalid Captain history item: %+v", item)
		}
		delete(want, item.FundingID)
	}
	if len(want) != 0 || strings.Contains(string(raw), "providerReference") {
		t.Fatalf("incomplete or private history: %s", raw)
	}
	if got := string(readWallet(t, ctx, walletOrigin, captain, "/v1/captains/me/personal-funding", 200)); !strings.Contains(got, `"postedPersonalFundingYer":"29"`) {
		t.Fatalf("Captain personal funding HTTP result=%s", got)
	}
	_, err = reader.ExecContext(ctx, "SELECT * FROM wlt.wallet_funding_balances")
	assertSQLState(t, err, "42501")
	var count, unbalanced int
	if err := owner.QueryRowContext(ctx, `SELECT count(*), count(*) FILTER (WHERE legs<>2 OR net<>0)
		FROM (SELECT funding_id,count(*) AS legs,sum(CASE side WHEN 'debit' THEN amount_yer ELSE -amount_yer END) AS net
		FROM wlt.wallet_funding_entries WHERE beneficiary_role='captain' GROUP BY funding_id) AS postings`).Scan(&count, &unbalanced); err != nil || count != 3 || unbalanced != 0 {
		t.Fatalf("Captain immutable postings=%d unbalanced=%d err=%v", count, unbalanced, err)
	}
	after := string(readWallet(t, ctx, walletOrigin, customer, "/v1/wallets/me", 200))
	afterHistory := string(readWallet(t, ctx, walletOrigin, customer, "/v1/wallets/me/transactions", 200))
	if before != after || beforeHistory != afterHistory || strings.Contains(afterHistory, ref) {
		t.Fatal("Captain funding changed the same actor's Customer readback")
	}
	t.Log("WLT_CAPTAIN_PERSONAL_FUNDING_PASS shared_journal=true exact_role=true cross_role_denied=true replay=true reversal=true no_earnings=true customer_unchanged=true")
}
