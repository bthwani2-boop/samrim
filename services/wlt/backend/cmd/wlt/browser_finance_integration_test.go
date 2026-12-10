package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/wallet"
)

const operatorBrowserOrigin = "http://localhost:13000"

func verifyBrowserFinanceAuthority(t *testing.T, ctx context.Context, owner, runtime, identity *sql.DB, identityOrigin, dshOrigin, merchant string) {
	t.Helper()
	// The database fixture supplies only pre-registered synthetic public keys.
	// Every session and grant is issued by the actual Identity executable.
	type browserActor struct {
		actor, family string
		cookies       []*http.Cookie
	}
	endpoint, err := url.Parse(identityOrigin)
	if err != nil {
		t.Fatal(err)
	}
	identityHost := "identity.bthwani.localhost:" + endpoint.Port()
	client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	exchange := func(method, path string, payload []byte, actor *browserActor, operation string, want int) ([]byte, []*http.Cookie) {
		t.Helper()
		r, err := http.NewRequestWithContext(ctx, method, identityOrigin+path, bytes.NewReader(payload))
		if err != nil {
			t.Fatal(err)
		}
		r.Host = identityHost
		r.Header.Set("Origin", operatorBrowserOrigin)
		r.Header.Set("Sec-Fetch-Site", "cross-site")
		r.Header.Set("Sec-Fetch-Mode", "cors")
		r.Header.Set("Sec-Fetch-Dest", "empty")
		r.Header.Set("X-Bthwani-Session", "1")
		if len(payload) != 0 {
			r.Header.Set("Content-Type", "application/json")
		}
		if actor != nil {
			for _, cookie := range actor.cookies {
				r.AddCookie(cookie)
			}
			r.Header.Set("X-Session-Context", "operator:"+actor.actor+":"+actor.family)
		}
		if operation != "" {
			r.Header.Set("X-Bthwani-Owner-Operation", operation)
		}
		res, err := client.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(io.LimitReader(res.Body, 32769))
		if err != nil || len(body) > 32768 || res.StatusCode != want || res.Header.Get("Cache-Control") != "no-store" ||
			res.Header.Get("Access-Control-Allow-Origin") != operatorBrowserOrigin || res.Header.Get("Access-Control-Allow-Credentials") != "true" {
			t.Fatalf("Identity browser %s: status=%d expected=%d error=%v", path, res.StatusCode, want, err)
		}
		return body, res.Cookies()
	}
	login := func(actorID string) *browserActor {
		t.Helper()
		key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		id, handle := make([]byte, 32), make([]byte, 32)
		if _, err = rand.Read(id); err != nil {
			t.Fatal(err)
		}
		if _, err = rand.Read(handle); err != nil {
			t.Fatal(err)
		}
		// Fixed COSE EC2/ES256 public-key fixture (WebAuthn Level 3, §6.5.1.1).
		// The Go standard library signs; the actual Identity WebAuthn library
		// verifies. No production serialization or cryptography is implemented here.
		cose := []byte{0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20}
		cose = append(cose, key.PublicKey.X.FillBytes(make([]byte, 32))...)
		cose = append(cose, 0x22, 0x58, 0x20)
		cose = append(cose, key.PublicKey.Y.FillBytes(make([]byte, 32))...)
		marshal := func(v any) []byte {
			t.Helper()
			b, e := json.Marshal(v)
			if e != nil {
				t.Fatal(e)
			}
			return b
		}
		cred := marshal(map[string]any{"id": id, "publicKey": cose, "attestationType": "none", "attestationFormat": "none",
			"flags": map[string]bool{"userPresent": true, "userVerified": true}, "authenticator": map[string]int{"signCount": 0}})
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actors(id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp())", actorID)
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.actor_roles(actor_id,role,status) VALUES($1,'operator','ACTIVE')", actorID)
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.operator_permissions(actor_id,permission) VALUES($1,'finance')", actorID)
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.operator_passkey_users(rp_id,actor_id,user_handle) VALUES('localhost',$1,$2)", actorID, handle)
		executeFixture(t, ctx, identity, "INSERT INTO identity_test_wlt.operator_passkey_credentials(rp_id,credential_id,actor_id,credential_json) VALUES('localhost',$1,$2,$3)", id, actorID, string(cred))
		optionsBody, _ := exchange("POST", "/v1/browser/sessions/passkey/options", nil, nil, "", 200)
		var options struct {
			CeremonyID string `json:"ceremonyId"`
			Options    struct {
				PublicKey struct {
					Challenge string `json:"challenge"`
					RPID      string `json:"rpId"`
				} `json:"publicKey"`
			} `json:"options"`
		}
		if json.Unmarshal(optionsBody, &options) != nil || options.CeremonyID == "" || options.Options.PublicKey.Challenge == "" || options.Options.PublicKey.RPID != "localhost" {
			t.Fatal("invalid real WebAuthn challenge")
		}
		raw := marshal(map[string]any{"type": "webauthn.get", "challenge": options.Options.PublicKey.Challenge, "origin": operatorBrowserOrigin, "crossOrigin": false})
		rpHash := sha256.Sum256([]byte("localhost"))
		authData := make([]byte, 37)
		copy(authData, rpHash[:])
		authData[32] = 0x05
		binary.BigEndian.PutUint32(authData[33:], 1)
		clientHash := sha256.Sum256(raw)
		signed := sha256.Sum256(append(authData, clientHash[:]...))
		signature, err := ecdsa.SignASN1(rand.Reader, key, signed[:])
		if err != nil {
			t.Fatal(err)
		}
		encode := base64.RawURLEncoding.EncodeToString
		proof := marshal(map[string]any{"ceremonyId": options.CeremonyID, "credential": map[string]any{
			"id": encode(id), "rawId": encode(id), "type": "public-key", "response": map[string]string{
				"clientDataJSON": encode(raw), "authenticatorData": encode(authData), "signature": encode(signature), "userHandle": encode(handle)}}})
		body, cookies := exchange("POST", "/v1/browser/sessions/passkey", proof, nil, "", 200)
		var state struct {
			Enabled bool `json:"enabled"`
			Session *struct {
				ActorID string `json:"actorId"`
				Role    string `json:"role"`
			} `json:"session"`
			FamilyID        string `json:"familyId"`
			RenewalRequired bool   `json:"renewalRequired"`
		}
		if json.Unmarshal(body, &state) != nil || !state.Enabled || state.Session == nil || state.Session.ActorID != actorID ||
			state.Session.Role != "operator" || state.FamilyID == "" || state.RenewalRequired || len(cookies) != 2 {
			t.Fatal("real browser session missing")
		}
		for _, cookie := range cookies {
			if !cookie.Secure || !cookie.HttpOnly || !cookie.Partitioned || cookie.SameSite != http.SameSiteNoneMode || bytes.Contains(body, []byte(cookie.Value)) {
				t.Fatal("browser credential boundary violated")
			}
		}
		return &browserActor{actorID, state.FamilyID, cookies}
	}
	issue := func(actor *browserActor, operation string, want int) string {
		t.Helper()
		body, _ := exchange("POST", "/v1/browser/sessions/owner-grant", nil, actor, operation, want)
		if want != 200 {
			return ""
		}
		var receipt struct {
			Grant string `json:"grant"`
		}
		if json.Unmarshal(body, &receipt) != nil || len(receipt.Grant) != 91 {
			t.Fatal("invalid real owner grant")
		}
		return receipt.Grant
	}
	proposer, reviewer := login("browser-finance-proposer"), login("browser-finance-reviewer")
	h, err := wallet.NewHandler(runtime, identityOrigin, dshOrigin, false, operatorBrowserOrigin, "")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(h)
	defer server.Close()
	const base = "/v1/operators/stores/browser-finance/commercial-agreement"
	const proposeOp = "recordIsolatedFinanceAgreementProposal"
	const decideOp = "recordIsolatedFinanceAgreementDecision"
	const reviewOp = "getOperatorCommercialAgreementReview"
	request := func(method, path, grant string, input any, want int) map[string]any {
		t.Helper()
		var data []byte
		if input != nil {
			data, err = json.Marshal(input)
			if err != nil {
				t.Fatal(err)
			}
		}
		r, e := http.NewRequestWithContext(ctx, method, server.URL+path, bytes.NewReader(data))
		if e != nil {
			t.Fatal(e)
		}
		r.Header.Set("Origin", operatorBrowserOrigin)
		r.Header.Set("Sec-Fetch-Site", "cross-site")
		r.Header.Set("Sec-Fetch-Mode", "cors")
		r.Header.Set("Sec-Fetch-Dest", "empty")
		if grant != "" {
			r.Header.Set("Authorization", "Bearer "+grant)
		}
		if input != nil {
			r.Header.Set("Content-Type", "application/json")
		}
		if method == "OPTIONS" {
			r.Header.Set("Access-Control-Request-Method", "POST")
			r.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
		}
		response, e := client.Do(r)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		b, e := io.ReadAll(io.LimitReader(response.Body, 16385))
		if e != nil || response.StatusCode != want || len(b) > 16384 || response.Header.Get("Cache-Control") != "no-store" ||
			response.Header.Get("Access-Control-Allow-Origin") != operatorBrowserOrigin || response.Header.Get("Access-Control-Allow-Credentials") != "" {
			t.Fatalf("WLT %s status=%d want=%d err=%v body=%s", path, response.StatusCode, want, e, b)
		}
		if want == 204 {
			if len(b) != 0 {
				t.Fatal("preflight returned body")
			}
			return nil
		}
		var got map[string]any
		if json.Unmarshal(b, &got) != nil {
			t.Fatal("invalid WLT receipt")
		}
		return got
	}
	assertReceipt := func(got map[string]any, state, operation string, decision bool) {
		t.Helper()
		wantLen := 4
		if decision {
			wantLen = 5
		}
		if len(got) != wantLen || got["storeId"] != "browser-finance" || got["version"] != float64(1) || got["operationId"] != operation ||
			got["state"] != state || (decision && got["proposalOperationId"] != "browser-proposal-01") {
			t.Fatalf("wrong receipt %v", got)
		}
	}
	proposal := map[string]any{"expectedVersion": 0, "operationId": "browser-proposal-01", "feeModel": "COMMISSION", "collector": "PLATFORM_MANAGED", "commissionBasisPoints": 375,
		"fulfillmentModes": []string{"CUSTOMER_PICKUP"}, "proposedEffectiveAt": "2027-02-01T00:00:00Z", "reason": "synthetic browser proposal"}
	decision := map[string]any{"version": 1, "proposalOperationId": "browser-proposal-01", "operationId": "browser-review-01", "decision": "FINANCE_APPROVED", "reason": "synthetic browser review"}
	request("OPTIONS", base+"/proposals", "", nil, 204)
	wrong := issue(proposer, reviewOp, 200)
	request("POST", base+"/proposals", wrong, proposal, 401)
	assertReceipt(request("POST", base+"/proposals", issue(proposer, proposeOp, 200), proposal, 200), "RECORDED", "browser-proposal-01", false)
	assertReceipt(request("POST", base+"/proposals", issue(proposer, proposeOp, 200), proposal, 200), "REPLAYED", "browser-proposal-01", false)
	consent := wallet.AgreementDecision{StoreID: "browser-finance", Version: 1, ProposalOperationID: "browser-proposal-01", OperationID: "browser-consent-01", Decision: "ACCEPTED", Reason: "synthetic native consent"}
	if state, err := decisionHTTP(ctx, server.URL, "merchants", merchant, consent); err != nil || state != "RECORDED" {
		t.Fatalf("real Merchant consent %q %v", state, err)
	}
	request("POST", base+"/decisions", issue(proposer, decideOp, 200), decision, 409)
	assertReceipt(request("POST", base+"/decisions", issue(reviewer, decideOp, 200), decision, 200), "RECORDED", "browser-review-01", true)
	assertReceipt(request("POST", base+"/decisions", issue(reviewer, decideOp, 200), decision, 200), "REPLAYED", "browser-review-01", true)
	read := func() {
		t.Helper()
		got := request("GET", base, issue(reviewer, reviewOp, 200), nil, 200)
		p, ok := got["proposal"].(map[string]any)
		if !ok || got["storeId"] != "browser-finance" || p["operationId"] != "browser-proposal-01" || p["reviewState"] != "REVIEW_APPROVED_PENDING_ACTIVATION" {
			t.Fatalf("wrong durable review %v", got)
		}
	}
	read()
	// Exercise every non-Store Finance operation with real operation-bound
	// Identity grants. Readback is an actual WLT database read, not a mock.
	type financeRequest struct {
		method, path, operation string
		input                   any
	}
	readOperations := []financeRequest{
		{"GET", "/v1/operators/withdrawals/browser-authz-withdrawal", "getOperatorCustomerManualWithdrawal", nil},
		{"GET", "/v1/operators/orders/browser-authz-order/refund-compensations", "listOperatorOrderRefundCompensations", nil},
		{"GET", "/v1/operators/beneficiaries/captain/browser-authz-captain/destination", "getOperatorBeneficiaryDestination", nil},
	}
	writeOperations := []financeRequest{
		{"POST", "/v1/operators/withdrawals/browser-authz-withdrawal/events", "recordOperatorCustomerManualWithdrawalEvent",
			map[string]any{"operationId": "browser-authz-wd-event", "stage": "REQUESTED", "customerActorId": "wallet-one", "amountYer": "100", "statementReference": nil, "reason": "synthetic rejection"}},
		{"POST", "/v1/operators/orders/browser-authz-order/refund-compensations", "recordOperatorOrderRefundCompensation",
			map[string]any{"adjustmentId": "browser-authz-adjustment", "orderLineId": "browser-authz-line", "customerActorId": "wallet-one", "originalLineAmountYer": "100", "compensatedAmountYer": "50", "reason": "synthetic rejection"}},
		{"POST", "/v1/operators/beneficiaries/captain/browser-authz-captain/destination", "recordOperatorBeneficiaryDestination",
			map[string]any{"operationId": "browser-authz-destination", "providerId": "synthetic-provider", "identifierType": "ACCOUNT", "receivingIdentifier": "synthetic-account", "officialName": "Synthetic Captain", "status": "VERIFIED", "reason": "synthetic rejection"}},
	}
	for _, op := range readOperations {
		request(op.method, op.path, issue(reviewer, op.operation, 200), nil, 200)
		request(op.method, op.path, issue(reviewer, reviewOp, 200), nil, 401)
	}
	allOperations := append(readOperations, writeOperations...)
	grants := make([]string, len(allOperations))
	for i, op := range allOperations {
		grants[i] = issue(reviewer, op.operation, 200)
	}

	revoked := issue(reviewer, decideOp, 200)
	executeFixture(t, ctx, identity, "UPDATE identity_test_wlt.operator_permissions SET state='REVOKED' WHERE actor_id=$1 AND permission='finance'", reviewer.actor)
	issue(reviewer, decideOp, 403)
	request("POST", base+"/decisions", revoked, decision, 403)
	for i, op := range allOperations {
		request(op.method, op.path, grants[i], op.input, 403)
	}
	for _, query := range []string{
		"SELECT count(*) FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id='browser-authz-withdrawal'",
		"SELECT count(*) FROM wlt.order_refund_compensations WHERE adjustment_id='browser-authz-adjustment'",
		"SELECT count(*) FROM wlt.beneficiary_destinations WHERE beneficiary_actor_id='browser-authz-captain'",
	} {
		var count int
		if err := owner.QueryRowContext(ctx, query).Scan(&count); err != nil || count != 0 {
			t.Fatalf("revoked Finance command changed durable state: count=%d err=%v", count, err)
		}
	}

	var count, allocations int
	var actors string
	if err = owner.QueryRowContext(ctx, `SELECT count(*),string_agg(actor_id,',' ORDER BY stage) FROM wlt.store_commercial_agreement_decisions WHERE store_id='browser-finance'`).Scan(&count, &actors); err != nil || count != 2 || actors != "browser-finance-reviewer,wallet-one" {
		t.Fatalf("durable actor proof count=%d actors=%s err=%v", count, actors, err)
	}
	if err = owner.QueryRowContext(ctx, "SELECT count(*) FROM wlt.order_payment_allocations WHERE store_id='browser-finance'").Scan(&allocations); err != nil || allocations != 0 {
		t.Fatal("review unexpectedly allocated money")
	}
	executeFixture(t, ctx, identity, "UPDATE identity_test_wlt.operator_permissions SET state='ACTIVE' WHERE actor_id=$1 AND permission='finance'", reviewer.actor)
	old := issue(reviewer, decideOp, 200)
	_, reviewer.cookies = exchange("POST", "/v1/browser/sessions/refresh", nil, reviewer, "", 200)
	request("POST", base+"/decisions", old, decision, 401)
	read()
	t.Log("WLT_BROWSER_FINANCE_REAL_OWNER_PASS real_webauthn=true real_identity=true real_dsh=true real_postgresql=true direct_read_write=true exact_replay=true revoked_permission=true rotation=true no_activation=true")
}
