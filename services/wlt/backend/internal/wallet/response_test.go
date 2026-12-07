package wallet

import (
	"bytes"
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestAllProtectedWalletRoutesEmitCanonicalAuthenticationChallenge(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{9}, 32))
	var ownerCalls atomic.Int32
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		ownerCalls.Add(1)
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		writeIdentityRejectionFixture(w, http.StatusUnauthorized)
	}))
	defer owner.Close()
	mux := newWalletReadRoutes(fixtureOwnerPeers(t, owner.URL), func(context.Context, string) (walletAmounts, error) {
		t.Fatal("unauthenticated request reached financial balance")
		return walletAmounts{}, nil
	}, nil, nil, nil, nil)
	var commandCalls atomic.Int32
	deniedDecision := func(context.Context, string, AgreementDecision) (string, time.Time, error) {
		commandCalls.Add(1)
		return "", time.Time{}, ErrAgreementUnauthorized
	}
	deniedProposal := func(context.Context, string, AgreementProposal) (AgreementProposalReceipt, time.Time, error) {
		commandCalls.Add(1)
		return AgreementProposalReceipt{}, time.Time{}, ErrAgreementUnauthorized
	}
	mountAgreementCommandRoutes(mux, deniedDecision, deniedDecision, deniedProposal)
	handler := walletTransport(mux, nil)
	for _, route := range []struct{ method, path, body string }{
		{http.MethodGet, "/v1/wallets/me", ""},
		{http.MethodGet, "/v1/captains/me/personal-funding", ""},
		{http.MethodGet, "/v1/captains/me/personal-funding/transactions", ""},
		{http.MethodGet, "/v1/wallets/me/transactions", ""},
		{http.MethodGet, "/v1/wallets/me/order-payment-allocations/checkout-0001", ""},
		{http.MethodGet, "/v1/merchants/stores/store-a/commercial-agreement", ""},
		{http.MethodGet, "/v1/operators/stores/store-a/commercial-agreement", ""},
		{http.MethodPost, merchantDecisionPath, validDecisionBody},
		{http.MethodPost, financeDecisionPath, strings.Replace(validDecisionBody, "ACCEPTED", "FINANCE_APPROVED", 1)},
		{http.MethodPost, proposalPath, proposalBody},
	} {
		t.Run(route.method+" "+route.path, func(t *testing.T) {
			for _, tc := range []struct {
				values    []string
				canonical bool
			}{
				{nil, false}, {[]string{""}, false}, {[]string{"Bearer malformed"}, false},
				{[]string{token, token}, false}, {[]string{token + "="}, false},
				{[]string{"Bearer " + strings.Repeat("A", 42) + "B"}, false},
				{[]string{token + " "}, false}, {[]string{"bearer " + strings.TrimPrefix(token, "Bearer ")}, false},
				{[]string{token + "," + token}, false}, {[]string{token}, true},
			} {
				beforeOwner, beforeCommand := ownerCalls.Load(), commandCalls.Load()
				r := httptest.NewRequest(route.method, route.path, strings.NewReader(route.body))
				for _, auth := range tc.values {
					r.Header.Add("Authorization", auth)
				}
				if route.method == http.MethodPost {
					r.Header.Set("Content-Type", "application/json")
				}
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, r)
				if !tc.canonical && (ownerCalls.Load() != beforeOwner || commandCalls.Load() != beforeCommand) {
					t.Fatal("invalid credential reached an owner")
				}
				challenges := w.Result().Header.Values("WWW-Authenticate")
				if w.Code != http.StatusUnauthorized || len(challenges) != 1 || challenges[0] != `Bearer realm="wlt"` ||
					w.Header().Get("Cache-Control") != "no-store" ||
					w.Header().Get("Content-Type") != "application/json" ||
					w.Header().Get("X-Content-Type-Options") != "nosniff" ||
					strings.TrimSpace(w.Body.String()) != `{"error":"UNAUTHORIZED"}` {
					t.Errorf("unexpected authentication response: %d, challenge=%q, body=%s", w.Code, challenges, w.Body.String())
				}
			}
		})
	}
	// Non-authentication failures retain their distinct status and body.
	for _, tc := range []struct {
		method, path string
		code         int
	}{
		{http.MethodGet, "/v1/wallets/me?actorId=foreign", http.StatusBadRequest},
		{http.MethodPost, "/v1/wallets/me", http.StatusMethodNotAllowed},
	} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		if w.Code != tc.code || len(w.Result().Header.Values("WWW-Authenticate")) != 0 {
			t.Fatalf("non-authentication rejection changed: %d %v", w.Code, w.Result().Header)
		}
	}
}

func TestAllAuthorizedReadsUseEarliestSessionDeadline(t *testing.T) {
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{4}, 32))
	for _, tc := range []struct {
		name                              string
		expired, cancelRead, cancelVerify bool
		want, reads, verifies             int
	}{
		{"current", false, false, false, 200, 1, 2},
		{"expired-before-read", true, false, false, 401, 0, 1},
		{"cancelled-during-read", false, true, false, 503, 1, 1},
		{"cancelled-during-verification", false, false, true, 503, 1, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			parent, cancel := context.WithCancel(t.Context())
			defer cancel()
			expiry := time.Now().Add(2 * time.Second)
			if tc.expired {
				expiry = time.Now().Add(-time.Second)
			}
			calls, reads := 0, 0
			verify := func(ctx context.Context, auth string) (principal, int) {
				calls++
				if auth != token {
					t.Fatal("wrong credential")
				}
				if calls == 2 {
					if deadline, ok := ctx.Deadline(); !ok || !deadline.Equal(expiry) {
						t.Fatal("final authority observation escaped first expiry")
					}
					if tc.cancelVerify {
						cancel()
					}
				}
				// A later observation may report a longer lifetime, but
				// must never extend the original request.
				at := expiry
				if calls == 2 {
					at = at.Add(time.Hour)
				}
				return principal{ActorID: "wallet-one", Role: "customer", Expires: at}, http.StatusOK
			}
			read := func(ctx context.Context, actor string) (any, error) {
				reads++
				if deadline, ok := ctx.Deadline(); !ok || !deadline.Equal(expiry) || actor != "wallet-one" {
					t.Fatal("read escaped original authority")
				}
				if tc.cancelRead {
					cancel()
				}
				return map[string]string{"privateFact": "synthetic"}, nil
			}
			req := httptest.NewRequest(http.MethodGet, "/v1/wallets/me", nil).WithContext(parent)
			req.Header.Set("Authorization", token)
			rec := httptest.NewRecorder()
			serveAuthorizedRead(rec, req, verify, read)
			if rec.Code != tc.want || calls != tc.verifies || reads != tc.reads ||
				strings.Contains(rec.Body.String(), "privateFact") != (tc.want == 200) {
				t.Fatalf("status=%d reads=%d observations=%d body=%s", rec.Code, reads, calls, rec.Body.String())
			}
		})
	}
}

type delayedFinancialDocument struct {
	delay  time.Duration
	cancel func()
}

func (d delayedFinancialDocument) MarshalJSON() ([]byte, error) {
	time.Sleep(d.delay)
	if d.cancel != nil {
		d.cancel()
	}
	return []byte("{\"privateFact\":\"synthetic\"}"), nil
}

func TestPrivateReadSettlementRejectsExpiredOrCancelledEncoding(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		first, second, delay time.Duration
		cancel               bool
		status               int
	}{
		{"current", 2 * time.Second, time.Second, 0, false, 200},
		{"earlier original expiry", time.Second, 2 * time.Second, time.Second, false, 503},
		{"shorter final expiry", 2 * time.Second, time.Second, time.Second, false, 503},
		{"cancelled during encoding", 2 * time.Second, time.Second, 0, true, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				parent, cancel := context.WithCancel(t.Context())
				defer cancel()
				calls := 0
				verify := func(context.Context, string) (principal, int) {
					calls++
					expiry := tc.first
					if calls == 2 {
						expiry = tc.second
					}
					return principal{ActorID: "wallet-one", Role: "customer", Expires: start.Add(expiry)}, 200
				}
				req := httptest.NewRequest(http.MethodGet, "/v1/wallets/me", nil).WithContext(parent)
				req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
				rec := httptest.NewRecorder()
				serveAuthorizedRead(rec, req, verify, func(context.Context, string) (any, error) {
					doc := delayedFinancialDocument{delay: tc.delay}
					if tc.cancel {
						doc.cancel = cancel
					}
					return doc, nil
				})
				if rec.Code != tc.status || strings.Contains(rec.Body.String(), "privateFact") != (tc.status == 200) || calls != 2 {
					t.Fatalf("status=%d calls=%d body=%s", rec.Code, calls, rec.Body.String())
				}
			})
		})
	}
}

func TestPrivateCommandSettlementRequiresCurrentEvidence(t *testing.T) {
	for _, path := range []string{merchantDecisionPath, financeDecisionPath, proposalPath} {
		t.Run(path, func(t *testing.T) {
			for _, tc := range []struct {
				name                      string
				expiry                    time.Duration
				missing, cancel, conflict bool
				status                    int
			}{
				{name: "current receipt", expiry: time.Second, status: 200},
				{name: "current conflict", expiry: time.Second, conflict: true, status: 409},
				{name: "expired receipt", expiry: -time.Second, status: 503},
				{name: "expired conflict", expiry: -time.Second, conflict: true, status: 503},
				{name: "missing receipt evidence", missing: true, status: 503},
				{name: "missing conflict evidence", missing: true, conflict: true, status: 503},
				{name: "cancelled receipt", expiry: time.Second, cancel: true, status: 503},
				{name: "cancelled conflict", expiry: time.Second, cancel: true, conflict: true, status: 503},
			} {
				t.Run(tc.name, func(t *testing.T) {
					ctx, cancel := context.WithCancel(t.Context())
					defer cancel()
					expires := time.Now().Add(tc.expiry)
					if tc.missing {
						expires = time.Time{}
					}
					var outcome error
					if tc.conflict {
						outcome = ErrAgreementConflict
					}
					calls := 0
					decision := func(context.Context, string, AgreementDecision) (string, time.Time, error) {
						calls++
						if tc.cancel {
							cancel()
						}
						return "RECORDED", expires, outcome
					}
					proposal := func(context.Context, string, AgreementProposal) (AgreementProposalReceipt, time.Time, error) {
						calls++
						if tc.cancel {
							cancel()
						}
						return AgreementProposalReceipt{Version: 1}, expires, outcome
					}
					body := validDecisionBody
					unavailable, conflict := "DECISION_UNCONFIRMED", "DECISION_CONFLICT"
					if path == financeDecisionPath {
						body = strings.Replace(body, "ACCEPTED", "FINANCE_APPROVED", 1)
					}
					if path == proposalPath {
						body = proposalBody
						unavailable, conflict = "PROPOSAL_UNCONFIRMED", "PROPOSAL_CONFLICT"
					}
					rec := httptest.NewRecorder()
					agreementCommandRoutes(decision, decision, proposal).ServeHTTP(rec, decisionRequest(path, body).WithContext(ctx))
					if rec.Code != tc.status || calls != 1 {
						t.Fatalf("status=%d calls=%d body=%s", rec.Code, calls, rec.Body.String())
					}
					switch tc.status {
					case 200:
						if !strings.Contains(rec.Body.String(), "\"state\":\"RECORDED\"") {
							t.Fatal(rec.Body.String())
						}
					case 409:
						if rec.Body.String() != "{\"error\":\""+conflict+"\"}\n" {
							t.Fatal(rec.Body.String())
						}
					case 503:
						if rec.Body.String() != "{\"error\":\""+unavailable+"\"}\n" {
							t.Fatal(rec.Body.String())
						}
					}
				})
			}
		})
	}
}

func TestOwnerReplyRefusesUnserializableDocuments(t *testing.T) {
	for _, code := range []string{"OWNER_UNAVAILABLE", "PROPOSAL_UNCONFIRMED", "DECISION_UNCONFIRMED"} {
		for _, value := range []any{
			map[string]any{"amount": make(chan int)},
			map[string]string{"actorId": string([]byte{0xff})},
		} {
			rec := httptest.NewRecorder()
			rec.Header().Set("WWW-Authenticate", "stale challenge")
			reply(rec, http.StatusOK, value, code, t.Context(), time.Now().Add(time.Minute))
			if rec.Code != http.StatusServiceUnavailable || rec.Body.String() != "{\"error\":\""+code+"\"}\n" {
				t.Fatalf("invalid document admitted: %d %q", rec.Code, rec.Body.String())
			}
			if rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("Content-Type") != "application/json" ||
				rec.Header().Get("X-Content-Type-Options") != "nosniff" || rec.Header().Get("WWW-Authenticate") != "" {
				t.Fatalf("wrong response representation: %v", rec.Header())
			}
		}
	}
	rec := httptest.NewRecorder()
	failure(rec, http.StatusUnauthorized, "UNAUTHORIZED")
	if rec.Code != http.StatusUnauthorized || rec.Header().Get("WWW-Authenticate") != `Bearer realm="wlt"` ||
		rec.Body.String() != "{\"error\":\"UNAUTHORIZED\"}\n" {
		t.Fatalf("wrong denial representation: %d %s %v", rec.Code, rec.Body.String(), rec.Header())
	}
}

func TestReadAdmissionDistinguishesRequestInterruptionFromSessionExpiry(t *testing.T) {
	for _, tc := range []struct {
		name                           string
		cancelRequest                  bool
		requestBudget, delay, lifetime time.Duration
		want                           int
	}{
		{"caller cancellation", true, 3 * time.Second, 0, time.Minute, 503},
		{"caller deadline", false, time.Second, time.Second, time.Minute, 503},
		{"owner read budget", false, time.Minute, 4 * time.Second, time.Minute, 503},
		{"expired session", false, time.Minute, time.Second, time.Second, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				ctx, cancel := context.WithTimeout(t.Context(), tc.requestBudget)
				defer cancel()
				req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/v1/wallets/me", nil)
				req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
				w := httptest.NewRecorder()
				serveAuthorizedRead(w, req, func(context.Context, string) (principal, int) {
					time.Sleep(tc.delay)
					if tc.cancelRequest {
						cancel()
					}
					return principal{ActorID: "wallet-one", Role: "customer", Expires: start.Add(tc.lifetime)}, 200
				}, func(context.Context, string) (any, error) {
					t.Fatal("interrupted or expired read reached the financial projection")
					return nil, nil
				})
				if w.Code != tc.want {
					t.Fatalf("status=%d want=%d body=%s", w.Code, tc.want, w.Body.String())
				}
			})
		})
	}
}
