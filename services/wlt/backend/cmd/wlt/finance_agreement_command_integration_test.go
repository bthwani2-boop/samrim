package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
	"github.com/lib/pq"
)

// Each agreement write must admit the actual runtime connection before its
// first serialization SQL. The old statement below is a disposable native
// counterexample; no shadow function is admitted to any product command.
func verifyAgreementCatalogResolution(t *testing.T, ctx context.Context, owner, dsh *sql.DB, runtimeDSN, identityOrigin, dshOrigin, merchant, proposer, finance string) {
	t.Helper()
	const store = "catalog-lock"
	const shadowPath = "fixture_agreement_shadow,pg_catalog"
	executeFixture(t, ctx, dsh, "INSERT INTO dsh_test_wlt_agreement.stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES($1,'wallet-one','command-city','grocery','DIRECT','Synthetic',false)", store)
	executeFixture(t, ctx, owner, "CREATE SCHEMA fixture_agreement_shadow")
	defer executeFixture(t, ctx, owner, "DROP SCHEMA fixture_agreement_shadow CASCADE")
	executeFixture(t, ctx, owner, `CREATE FUNCTION fixture_agreement_shadow.hashtextextended(input text, seed bigint) RETURNS bigint LANGUAGE plpgsql AS $body$
BEGIN RAISE NOTICE 'WLT_FIXTURE_LOCK_SHADOW_EXECUTED'; RETURN pg_catalog.hashtextextended(input,seed); END $body$;`)
	executeFixture(t, ctx, owner, "REVOKE EXECUTE ON FUNCTION fixture_agreement_shadow.hashtextextended(text,bigint) FROM PUBLIC")
	connector, err := pq.NewConnector(runtimeDSN + "&search_path=fixture_agreement_shadow%2Cpg_catalog")
	if err != nil {
		t.Fatal(err)
	}
	var notices atomic.Int32
	db := sql.OpenDB(pq.ConnectorWithNoticeHandler(connector, func(n *pq.Error) {
		if n.Message == "WLT_FIXTURE_LOCK_SHADOW_EXECUTED" {
			notices.Add(1)
		}
	}))
	defer db.Close()
	db.SetMaxOpenConns(1)
	handler, err := wallet.NewHandler(db, identityOrigin, dshOrigin, false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	defer server.Close()
	assertPath := func(t *testing.T) {
		t.Helper()
		var got string
		if err := db.QueryRowContext(ctx, "SELECT pg_catalog.current_setting('search_path')").Scan(&got); err != nil || got != shadowPath {
			t.Fatal("agreement connection path changed", got, err)
		}
	}
	assertRows := func(t *testing.T, wantProposals, wantDecisions int) {
		t.Helper()
		var proposals, decisions int
		if err := owner.QueryRowContext(ctx, `SELECT
			(SELECT count(*) FROM wlt.store_commercial_agreement_proposals WHERE store_id=$1),
			(SELECT count(*) FROM wlt.store_commercial_agreement_decisions WHERE store_id=$1)`, store).Scan(&proposals, &decisions); err != nil || proposals != wantProposals || decisions != wantDecisions {
			t.Fatal("agreement durable effect mismatch", proposals, decisions, wantProposals, wantDecisions, err)
		}
	}
	points := int32(375)
	proposal := wallet.AgreementProposal{StoreID: store, OperationID: "catalog-lock-proposal", FeeModel: "COMMISSION", Collector: "PLATFORM_MANAGED", CommissionBasisPoints: &points, FulfillmentModes: []string{"CUSTOMER_PICKUP"}, ProposedEffectiveAt: time.Date(2027, 1, 1, 0, 0, 0, 123000, time.UTC), Reason: "synthetic catalog lock proof"}
	consent := wallet.AgreementDecision{StoreID: store, Version: 1, ProposalOperationID: proposal.OperationID, OperationID: "catalog-lock-consent", Decision: "ACCEPTED", Reason: "synthetic consent"}
	review := wallet.AgreementDecision{StoreID: store, Version: 1, ProposalOperationID: proposal.OperationID, OperationID: "catalog-lock-review", Decision: "FINANCE_APPROVED", Reason: "synthetic review"}
	for _, c := range []struct {
		name                                                 string
		proposals, decisions, afterProposals, afterDecisions int
		call                                                 func() (string, error)
	}{
		{"proposal", 0, 0, 1, 0, func() (string, error) { return proposalHTTP(ctx, server.URL, proposer, proposal) }},
		{"merchant consent", 1, 0, 1, 1, func() (string, error) { return decisionHTTP(ctx, server.URL, "merchants", merchant, consent) }},
		{"finance decision", 1, 1, 1, 2, func() (string, error) { return decisionHTTP(ctx, server.URL, "operators", finance, review) }},
	} {
		t.Run(c.name, func(t *testing.T) {
			assertRows(t, c.proposals, c.decisions)
			t.Run("untrusted catalog rejected before lock", func(t *testing.T) {
				executeFixture(t, ctx, owner, "GRANT USAGE ON SCHEMA fixture_agreement_shadow TO bthwani_wlt_runtime")
				defer executeFixture(t, ctx, owner, "REVOKE USAGE ON SCHEMA fixture_agreement_shadow FROM bthwani_wlt_runtime")
				executeFixture(t, ctx, owner, "GRANT EXECUTE ON FUNCTION fixture_agreement_shadow.hashtextextended(text,bigint) TO bthwani_wlt_runtime")
				defer executeFixture(t, ctx, owner, "REVOKE EXECUTE ON FUNCTION fixture_agreement_shadow.hashtextextended(text,bigint) FROM bthwani_wlt_runtime")
				assertPath(t)
				// This exact prior dispatch resolved the untrusted hash before
				// checking the connection. The native transaction ends here.
				if _, err := db.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('wlt:commercial-proposal:'||$1,0))", store); err != nil || notices.Swap(0) == 0 {
					t.Fatal("prior lock name resolution not reproduced", err)
				}
				state, err := c.call()
				if state != "" || !errors.Is(err, wallet.ErrAgreementUnconfirmed) || notices.Load() != 0 {
					t.Fatal("agreement dispatched before admission", state, err, notices.Load())
				}
				assertRows(t, c.proposals, c.decisions)
				assertPath(t)
			})
			state, err := c.call()
			if err != nil || state != "RECORDED" || notices.Load() != 0 {
				t.Fatal("restored agreement refused", state, err)
			}
			assertRows(t, c.afterProposals, c.afterDecisions)
			state, err = c.call()
			if err != nil || state != "REPLAYED" || notices.Load() != 0 {
				t.Fatal("exact agreement replay refused", state, err)
			}
			assertRows(t, c.afterProposals, c.afterDecisions)
			assertPath(t)
		})
	}
}

// Finance may decide only exact consented terms, never activate an agreement.
// Use the real Identity and the isolated durable WLT owner transaction.
func verifyFinanceCommandAuthority(t *testing.T, ctx context.Context, owner, reader, executor, identity, dsh *sql.DB, origin, dshOrigin, merchant, finance, other, proposer, revoked string) {
	t.Helper()
	commandHandler, err := wallet.NewHandler(executor, origin, dshOrigin, false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	commandServer := httptest.NewServer(commandHandler)
	defer commandServer.Close()
	deniedHandler, err := wallet.NewHandler(owner, origin, dshOrigin, false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	deniedServer := httptest.NewServer(deniedHandler)
	defer deniedServer.Close()
	call := func(serverURL, role, token string, d wallet.AgreementDecision, expected int, state string) {
		t.Helper()
		want, ok := map[int]error{200: nil, 400: wallet.ErrAgreementInvalid, 401: wallet.ErrAgreementUnauthorized, 403: wallet.ErrAgreementForbidden, 409: wallet.ErrAgreementConflict, 503: wallet.ErrAgreementUnconfirmed}[expected]
		if !ok {
			t.Fatalf("unsupported decision status %d", expected)
		}
		got, err := decisionHTTP(ctx, serverURL, role, token, d)
		if got != state || !errors.Is(err, want) {
			t.Fatalf("decision %s: %q %v want %q %v", d.StoreID, got, err, state, want)
		}
	}
	points := int32(375)
	effective := time.Date(2027, 1, 1, 0, 0, 0, 123000, time.UTC)
	proposal := func(store string) wallet.AgreementProposal {
		return wallet.AgreementProposal{StoreID: store, OperationID: "proposal-" + store,
			FeeModel: "COMMISSION", Collector: "PLATFORM_MANAGED", CommissionBasisPoints: &points,
			FulfillmentModes: []string{"CUSTOMER_PICKUP"}, ProposedEffectiveAt: effective, Reason: "synthetic proposal"}
	}
	assertReview := func(input wallet.AgreementProposal, state string) {
		t.Helper()
		for _, view := range []struct{ audience, bearer string }{{"merchants", merchant}, {"operators", finance}} {
			body := readWallet(t, ctx, commandServer.URL, view.bearer,
				"/v1/"+view.audience+"/stores/"+input.StoreID+"/commercial-agreement", http.StatusOK)
			var reply struct {
				StoreID  string `json:"storeId"`
				Proposal *struct {
					Version            int64     `json:"version"`
					OperationID        string    `json:"operationId"`
					Relation           string    `json:"storeRelation"`
					FeeModel           string    `json:"feeModel"`
					Collector          string    `json:"collector"`
					Currency           string    `json:"currency"`
					Commission         *int32    `json:"commissionBasisPoints"`
					SubscriptionAmount *string   `json:"subscriptionAmountYer"`
					SubscriptionPeriod *int32    `json:"subscriptionPeriodDays"`
					FulfillmentModes   []string  `json:"fulfillmentModes"`
					EffectiveAt        time.Time `json:"proposedEffectiveAt"`
					State              string    `json:"reviewState"`
				} `json:"proposal"`
			}
			decoder := json.NewDecoder(bytes.NewReader(body))
			decoder.DisallowUnknownFields()
			err := decoder.Decode(&reply)
			got := reply.Proposal
			if err != nil || reply.StoreID != input.StoreID || got == nil ||
				got.Version != input.ExpectedVersion+1 || got.OperationID != input.OperationID ||
				got.Relation != "DIRECT" || got.FeeModel != input.FeeModel || got.Collector != input.Collector ||
				got.Currency != "YER" || got.Commission == nil || *got.Commission != *input.CommissionBasisPoints ||
				got.SubscriptionAmount != nil || got.SubscriptionPeriod != nil ||
				!slices.Equal(got.FulfillmentModes, input.FulfillmentModes) ||
				!got.EffectiveAt.Equal(input.ProposedEffectiveAt) || got.State != state {
				t.Fatalf("%s review mismatch: %s %v", view.audience, body, err)
			}
		}
	}
	for _, store := range []string{"finance-approve", "finance-reject", "finance-pending", "finance-revoked", "finance-relation", "finance-transfer"} {
		input := proposal(store)
		assertProposalHTTP(t, ctx, commandServer.URL, proposer, input, 200, "RECORDED")
		assertReview(input, "AWAITING_MERCHANT_CONSENT")
		if store != "finance-pending" {
			consent := wallet.AgreementDecision{StoreID: store, Version: 1, ProposalOperationID: "proposal-" + store, OperationID: "consent-" + store, Decision: "ACCEPTED", Reason: "synthetic consent"}
			call(commandServer.URL, "merchants", merchant, consent, 200, "RECORDED")
			call(commandServer.URL, "merchants", merchant, consent, 200, "REPLAYED")
			assertReview(input, "AWAITING_FINANCE_REVIEW")
		}
	}
	decision := func(store, mode string) wallet.AgreementDecision {
		return wallet.AgreementDecision{StoreID: store, Version: 1, ProposalOperationID: "proposal-" + store, OperationID: "review-" + store, Decision: mode, Reason: "synthetic finance review"}
	}
	check := func(db *sql.DB, token string, d wallet.AgreementDecision, want string, wantErr error) {
		t.Helper()
		expected := map[error]int{nil: 200, wallet.ErrAgreementInvalid: 400, wallet.ErrAgreementUnauthorized: 401,
			wallet.ErrAgreementForbidden: 403, wallet.ErrAgreementConflict: 409, wallet.ErrAgreementUnconfirmed: 503}[wantErr]
		serverURL := commandServer.URL
		if db == owner {
			serverURL = deniedServer.URL
		}
		call(serverURL, "operators", token, d, expected, want)
	}
	approve := decision("finance-approve", "FINANCE_APPROVED")
	check(executor, merchant, approve, "", wallet.ErrAgreementForbidden)
	check(executor, other, approve, "", wallet.ErrAgreementForbidden)
	check(executor, "invalid", approve, "", wallet.ErrAgreementUnauthorized)
	check(owner, finance, approve, "", wallet.ErrAgreementUnconfirmed)
	check(executor, finance, decision("finance-approve", "ACCEPTED"), "", wallet.ErrAgreementInvalid)
	check(executor, finance, decision("finance-pending", "FINANCE_APPROVED"), "", wallet.ErrAgreementConflict)
	check(executor, proposer, approve, "", wallet.ErrAgreementConflict)
	t.Run("ambiguous agreement authority rejects both decision stages", func(t *testing.T) {
		withDuplicateWalletProjection(t, ctx, owner, "latest_commercial_agreement_reviews",
			"store_id IN ('finance-approve','finance-pending')", func() {
				check(executor, finance, approve, "", wallet.ErrAgreementUnconfirmed)
				consent := wallet.AgreementDecision{StoreID: "finance-pending", Version: 1,
					ProposalOperationID: "proposal-finance-pending", OperationID: "consent-finance-pending",
					Decision: "ACCEPTED", Reason: "synthetic consent"}
				call(commandServer.URL, "merchants", merchant, consent, http.StatusServiceUnavailable, "")
			})
		assertReview(proposal("finance-approve"), "AWAITING_FINANCE_REVIEW")
		assertReview(proposal("finance-pending"), "AWAITING_MERCHANT_CONSENT")
	})
	check(executor, finance, approve, "RECORDED", nil)
	check(executor, finance, approve, "REPLAYED", nil)
	changed := approve
	changed.Decision = "FINANCE_REJECTED"
	check(executor, finance, changed, "", wallet.ErrAgreementConflict)
	check(executor, finance, decision("finance-reject", "FINANCE_REJECTED"), "RECORDED", nil)
	assertReview(proposal("finance-approve"), "REVIEW_APPROVED_PENDING_ACTIVATION")
	assertReview(proposal("finance-reject"), "FINANCE_REJECTED")
	// Revoke the current Finance grant while the transaction waits at the
	// owner's actual advisory lock, then prove no durable approval escapes.
	lock, err := owner.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Rollback()
	if _, err = lock.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('wlt:commercial-proposal:finance-revoked',0))"); err != nil {
		t.Fatal(err)
	}
	type outcome struct {
		state string
		err   error
	}
	results := blockedWalletOperation(t, ctx, executor, lock, "pg_advisory_xact_lock", func(operationCtx context.Context) outcome {
		state, err := decisionHTTP(operationCtx, commandServer.URL, "operators", revoked, decision("finance-revoked", "FINANCE_APPROVED"))
		return outcome{state, err}
	})
	executeFixture(t, ctx, identity, "UPDATE identity_test_wlt.operator_permissions SET state='REVOKED' WHERE actor_id='finance-command-revoked' AND permission='finance'")
	if err = lock.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-results:
		if got.state != "" || !errors.Is(got.err, wallet.ErrAgreementForbidden) {
			t.Fatalf("revocation outcome: %+v", got)
		}
	case <-ctx.Done():
		t.Fatal("finance revocation proof timed out")
	}
	check(executor, revoked, decision("finance-revoked", "FINANCE_APPROVED"), "", wallet.ErrAgreementForbidden)
	executeFixture(t, ctx, dsh, "UPDATE dsh_test_wlt_agreement.stores SET relation='MARKETPLACE' WHERE id='finance-relation'")
	check(executor, finance, decision("finance-relation", "FINANCE_APPROVED"), "", wallet.ErrAgreementForbidden)
	transferLock, err := owner.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer transferLock.Rollback()
	if _, err = transferLock.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('wlt:commercial-proposal:finance-transfer',0))"); err != nil {
		t.Fatal(err)
	}
	transfer := blockedWalletOperation(t, ctx, executor, transferLock, "pg_advisory_xact_lock", func(operationCtx context.Context) outcome {
		state, err := decisionHTTP(operationCtx, commandServer.URL, "operators", finance, decision("finance-transfer", "FINANCE_APPROVED"))
		return outcome{state, err}
	})
	executeFixture(t, ctx, dsh, "UPDATE dsh_test_wlt_agreement.stores SET owner_actor_id='wallet-two' WHERE id='finance-transfer'")
	if err = transferLock.Commit(); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-transfer:
		if got.state != "" || !errors.Is(got.err, wallet.ErrAgreementForbidden) {
			t.Fatalf("ownership transfer outcome: %+v", got)
		}
	case <-ctx.Done():
		t.Fatal("finance ownership transfer proof timed out")
	}
	// A completed transfer also invalidates the former owner's pending consent
	// when a new Finance request starts after the transfer has committed.
	check(executor, finance, decision("finance-transfer", "FINANCE_APPROVED"), "", wallet.ErrAgreementForbidden)
	check(executor, finance, decision("finance-transfer", "FINANCE_REJECTED"), "", wallet.ErrAgreementForbidden)
	var count int
	if err = owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.store_commercial_agreement_decisions WHERE store_id LIKE 'finance-%' AND stage='FINANCE'").Scan(&count); err != nil || count != 2 {
		t.Fatalf("durable finance decision count %d %v", count, err)
	}
	for store, want := range map[string]string{"finance-approve": "REVIEW_APPROVED_PENDING_ACTIVATION", "finance-reject": "FINANCE_REJECTED", "finance-pending": "AWAITING_MERCHANT_CONSENT", "finance-revoked": "AWAITING_FINANCE_REVIEW"} {
		var state string
		if err = reader.QueryRowContext(ctx, "SELECT review_state FROM wlt.latest_commercial_agreement_reviews WHERE store_id=$1", store).Scan(&state); err != nil || state != want {
			t.Fatalf("%s state=%q want=%q err=%v", store, state, want, err)
		}
	}
	var allocations int
	if err := owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.order_payment_allocations WHERE store_id LIKE 'finance-%'").Scan(&allocations); err != nil || allocations != 0 {
		t.Fatalf("unexpected payment allocations %d %v", allocations, err)
	}
	t.Log("WLT_FINANCE_COMMAND_AUTHORITY_PASS http_proposal=true http_consent=true http_finance=true both_owner_reads=true real_identity=true real_dsh=true owner_transfer=true relation_denial=true distinct_authority=true replay=true rollback=true revocation=true no_activation=true no_allocation=true")
}
