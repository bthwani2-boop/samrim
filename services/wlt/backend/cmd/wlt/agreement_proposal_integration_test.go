package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
)

func verifyProposalCommandAuthority(t *testing.T, ctx context.Context, owner, reader, executor, identity, dsh *sql.DB, identityOrigin, dshOrigin, merchant, proposer, other, revoked string) {
	t.Helper()
	commandHandler, err := (servingConfiguration{identityOrigin: identityOrigin, dshOrigin: dshOrigin}).handler(executor)
	if err != nil {
		t.Fatal(err)
	}
	commandServer := httptest.NewServer(commandHandler)
	defer commandServer.Close()
	deniedHandler, err := (servingConfiguration{identityOrigin: identityOrigin, dshOrigin: dshOrigin}).handler(owner)
	if err != nil {
		t.Fatal(err)
	}
	deniedServer := httptest.NewServer(deniedHandler)
	defer deniedServer.Close()
	bps := int32(375)
	proposal := wallet.AgreementProposal{
		StoreID: "proposal-owner", OperationID: "proposal-owner-01", FeeModel: "COMMISSION",
		Collector: "PLATFORM_MANAGED", CommissionBasisPoints: &bps,
		FulfillmentModes:    []string{"CUSTOMER_PICKUP"},
		ProposedEffectiveAt: time.Date(2027, 2, 1, 0, 0, 0, 123000, time.UTC), Reason: "synthetic proposal",
	}
	check := func(db *sql.DB, bearer string, input wallet.AgreementProposal, state string, want error) {
		t.Helper()
		origin := commandServer.URL
		if db == owner {
			origin = deniedServer.URL
		}
		switch want {
		case nil:
			assertProposalHTTP(t, ctx, origin, bearer, input, 200, state)
		case wallet.ErrAgreementForbidden:
			assertProposalHTTP(t, ctx, origin, bearer, input, 403, "FORBIDDEN")
		case wallet.ErrAgreementConflict:
			assertProposalHTTP(t, ctx, origin, bearer, input, 409, "PROPOSAL_CONFLICT")
		case wallet.ErrAgreementUnconfirmed:
			assertProposalHTTP(t, ctx, origin, bearer, input, 503, "PROPOSAL_UNCONFIRMED")
		default:
			t.Fatalf("unsupported proposal expectation: %v", want)
		}
	}
	check(executor, merchant, proposal, "", wallet.ErrAgreementForbidden)
	check(executor, other, proposal, "", wallet.ErrAgreementForbidden)
	check(executor, revoked, proposal, "", wallet.ErrAgreementForbidden)
	check(owner, proposer, proposal, "", wallet.ErrAgreementUnconfirmed)
	check(executor, proposer, proposal, "RECORDED", nil)
	check(executor, proposer, proposal, "REPLAYED", nil)
	changed := proposal
	changed.Reason = "changed terms"
	check(executor, proposer, changed, "", wallet.ErrAgreementConflict)
	changed = proposal
	changed.OperationID = "proposal-owner-02"
	check(executor, proposer, changed, "", wallet.ErrAgreementConflict)
	changed.ExpectedVersion = 1
	amount, period := int64(9007199254740993), int32(30)
	changed.FeeModel, changed.CommissionBasisPoints = "SUBSCRIPTION", nil
	changed.SubscriptionAmountYER, changed.SubscriptionPeriodDays = &amount, &period
	check(executor, proposer, changed, "RECORDED", nil)
	check(executor, proposer, proposal, "REPLAYED", nil)

	var relation, state, actor, amountText string
	var effective time.Time
	if err := owner.QueryRowContext(ctx, `SELECT p.store_relation,s.review_state,p.proposed_by_actor,p.proposed_effective_at,p.subscription_amount_yer::text
		FROM wlt.store_commercial_agreement_proposals p JOIN wlt.commercial_agreement_review_states s USING (store_id,version)
		WHERE p.store_id=$1 AND p.version=2`, proposal.StoreID).Scan(&relation, &state, &actor, &effective, &amountText); err != nil ||
		relation != "DIRECT" || state != "AWAITING_MERCHANT_CONSENT" || actor != "finance-proposer" ||
		!effective.Equal(proposal.ProposedEffectiveAt) || amountText != strconv.FormatInt(amount, 10) {
		t.Fatalf("wrong durable proposal relation=%s state=%s actor=%s effective=%v amount=%s err=%v", relation, state, actor, effective, amountText, err)
	}
	duringStoreWait := func(store string, command func(context.Context) error, change func()) error {
		t.Helper()
		lock, err := owner.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer lock.Rollback()
		if _, err = lock.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('wlt:commercial-proposal:'||$1,0))", store); err != nil {
			t.Fatal(err)
		}
		done := blockedWalletOperation(t, ctx, executor, lock, "pg_advisory_xact_lock", command)
		change()
		if err = lock.Commit(); err != nil {
			t.Fatal(err)
		}
		select {
		case err = <-done:
			return err
		case <-ctx.Done():
			t.Fatal("command rollback proof timed out")
			return ctx.Err()
		}
	}
	blocked := proposal
	blocked.StoreID, blocked.OperationID = "proposal-lock", "proposal-lock-01"
	err = duringStoreWait(blocked.StoreID, func(operationCtx context.Context) error {
		_, err := proposalHTTP(operationCtx, commandServer.URL, proposer, blocked)
		return err
	}, func() {
		executeFixture(t, ctx, owner, "REVOKE SELECT ON wlt.customer_wallet_balances FROM bthwani_wlt_runtime")
	})
	executeFixture(t, ctx, owner, "GRANT SELECT ON wlt.customer_wallet_balances TO bthwani_wlt_runtime")
	if !errors.Is(err, wallet.ErrAgreementUnconfirmed) {
		t.Fatalf("expected rollback after runtime grant changed during Store wait: %v", err)
	}
	err = duringStoreWait(blocked.StoreID, func(operationCtx context.Context) error {
		_, err := proposalHTTP(operationCtx, commandServer.URL, proposer, blocked)
		return err
	}, func() {
		executeFixture(t, ctx, dsh, "UPDATE dsh_test_wlt_agreement.stores SET relation='MARKETPLACE' WHERE id='proposal-lock'")
	})
	if !errors.Is(err, wallet.ErrAgreementForbidden) {
		t.Fatalf("expected rollback after DSH relation changed: %v", err)
	}
	missing := wallet.AgreementDecision{StoreID: blocked.StoreID, Version: 1, ProposalOperationID: blocked.OperationID,
		OperationID: "review-missing-01", Decision: "FINANCE_APPROVED", Reason: "synthetic review"}
	err = duringStoreWait(missing.StoreID, func(operationCtx context.Context) error {
		_, err := decisionHTTP(operationCtx, commandServer.URL, "operators", proposer, missing)
		return err
	}, func() {
		executeFixture(t, ctx, identity, "UPDATE identity_test_wlt.operator_permissions SET state='REVOKED' WHERE actor_id='finance-proposer' AND permission='finance'")
	})
	if !errors.Is(err, wallet.ErrAgreementForbidden) {
		t.Fatalf("expected permission denial instead of disclosing the agreement conflict: %v", err)
	}
	var proposals, decisions int
	if err = owner.QueryRowContext(ctx, `SELECT
		(SELECT count(*) FROM wlt.store_commercial_agreement_proposals WHERE store_id IN ('proposal-owner','proposal-lock')),
		(SELECT count(*) FROM wlt.store_commercial_agreement_decisions WHERE store_id IN ('proposal-owner','proposal-lock'))`).Scan(&proposals, &decisions); err != nil ||
		proposals != 2 || decisions != 0 {
		t.Fatalf("proposal/decision counts %d/%d, error %v", proposals, decisions, err)
	}
	t.Log("WLT_PROPOSAL_COMMAND_AUTHORITY_PASS real_http=true current_identity=true real_dsh=true mutable_relation_rollback=true conflict_disclosure_denied=true exact_replay=true exact_yer=true no_decision=true")
}

// These tests exercise the same HTTP entrypoint as the application SDK.
// A transport error or malformed response is never counted as an owner denial.
func agreementCommandHTTP(ctx context.Context, origin, bearer, path, kind string, input, expected map[string]any) (string, error) {
	payload, err := json.Marshal(input)
	if err != nil {
		return "", err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, origin+path, bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	request.Header.Set("Authorization", "Bearer "+bearer)
	request.Header.Set("Content-Type", "application/json")
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, 4097))
	if err != nil {
		return "", err
	}
	if len(body) > 4096 || response.Header.Get("Cache-Control") != "no-store" || response.Header.Get("Content-Type") != "application/json" || response.Header.Get("Location") != "" {
		return "", fmt.Errorf("invalid agreement HTTP representation: %d", response.StatusCode)
	}
	var got map[string]any
	if err := json.Unmarshal(body, &got); err != nil {
		return "", err
	}
	if response.StatusCode == http.StatusOK {
		state, ok := got["state"].(string)
		if !ok || (state != "RECORDED" && state != "REPLAYED") || len(got) != len(expected)+1 {
			return "", fmt.Errorf("invalid agreement receipt: %s", body)
		}
		for field, value := range expected {
			if got[field] != value {
				return "", fmt.Errorf("agreement receipt mismatch: %s", body)
			}
		}
		return state, nil
	}
	if len(got) != 1 {
		return "", fmt.Errorf("invalid agreement rejection: %s", body)
	}
	switch response.StatusCode {
	case 400:
		if got["error"] == "INVALID_REQUEST" {
			return "", wallet.ErrAgreementInvalid
		}
	case 401:
		if got["error"] == "UNAUTHORIZED" && response.Header.Get("WWW-Authenticate") == "Bearer realm=\"wlt\"" {
			return "", wallet.ErrAgreementUnauthorized
		}
	case 403:
		if got["error"] == "FORBIDDEN" {
			return "", wallet.ErrAgreementForbidden
		}
	case 409:
		if got["error"] == kind+"_CONFLICT" {
			return "", wallet.ErrAgreementConflict
		}
	case 503:
		if got["error"] == kind+"_UNCONFIRMED" {
			return "", wallet.ErrAgreementUnconfirmed
		}
	}
	return "", fmt.Errorf("uncontracted agreement result: HTTP %d: %s", response.StatusCode, body)
}

func decisionHTTP(ctx context.Context, origin, audience, bearer string, d wallet.AgreementDecision) (string, error) {
	return agreementCommandHTTP(ctx, origin, bearer, "/v1/"+audience+"/stores/"+d.StoreID+"/commercial-agreement/decisions", "DECISION",
		map[string]any{"version": d.Version, "proposalOperationId": d.ProposalOperationID, "operationId": d.OperationID, "decision": d.Decision, "reason": d.Reason},
		map[string]any{"storeId": d.StoreID, "version": float64(d.Version), "proposalOperationId": d.ProposalOperationID, "operationId": d.OperationID})
}

func proposalHTTP(ctx context.Context, origin, bearer string, input wallet.AgreementProposal) (string, error) {
	document := map[string]any{
		"expectedVersion": input.ExpectedVersion, "operationId": input.OperationID, "feeModel": input.FeeModel,
		"collector": input.Collector, "commissionBasisPoints": input.CommissionBasisPoints, "subscriptionPeriodDays": input.SubscriptionPeriodDays,
		"fulfillmentModes": input.FulfillmentModes, "proposedEffectiveAt": input.ProposedEffectiveAt, "reason": input.Reason,
	}
	if input.SubscriptionAmountYER != nil {
		document["subscriptionAmountYer"] = strconv.FormatInt(*input.SubscriptionAmountYER, 10)
	}
	return agreementCommandHTTP(ctx, origin, bearer, "/v1/operators/stores/"+input.StoreID+"/commercial-agreement/proposals", "PROPOSAL", document,
		map[string]any{"storeId": input.StoreID, "version": float64(input.ExpectedVersion + 1), "operationId": input.OperationID})
}

func assertProposalHTTP(t *testing.T, ctx context.Context, origin, bearer string, input wallet.AgreementProposal, status int, outcome string) {
	t.Helper()
	state, err := proposalHTTP(ctx, origin, bearer, input)
	var expected error
	switch status {
	case 200:
	case 403:
		expected = wallet.ErrAgreementForbidden
	case 409:
		expected = wallet.ErrAgreementConflict
	case 503:
		expected = wallet.ErrAgreementUnconfirmed
	default:
		t.Fatalf("unsupported proposal expectation %d", status)
	}
	if status != 200 {
		outcome = ""
	}
	if state != outcome || !errors.Is(err, expected) {
		t.Fatalf("proposal %s result %q %v; expected %q %v", input.StoreID, state, err, outcome, expected)
	}
}
