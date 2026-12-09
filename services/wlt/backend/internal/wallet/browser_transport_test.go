package wallet

import (
	"context"
	"database/sql"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestBrowserTransportDefaultDeniesBeforeOwner(t *testing.T) {
	h, err := NewHandler(new(sql.DB), "http://127.0.0.1:3302", "http://127.0.0.1:8080", false, "", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{http.MethodGet, http.MethodOptions} {
		req := httptest.NewRequest(method, "/v1/wallets/me", nil)
		req.Header.Set("Origin", "http://localhost:8081")
		if method == http.MethodOptions {
			req.Header.Set("Access-Control-Request-Method", "GET")
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != 403 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Errorf("%s: status %d, unexpected browser admission", method, rec.Code)
		}
	}
}

func TestBrowserTransportDenials(t *testing.T) {
	const origin = "http://customer.bthwani.localhost:8081"
	h, err := NewHandler(new(sql.DB), "http://127.0.0.1:3302", "http://127.0.0.1:8080", false, origin, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, method, target, source, requested, headers string
		change                                           func(*http.Request)
	}{
		{"foreign", "GET", "/v1/wallets/me", "http://localhost:8082", "", "", nil},
		{"alias", "GET", "/v1/wallets/me", "http://127.0.0.1:8081", "", "", nil},
		{"opaque", "GET", "/v1/wallets/me", "null", "", "", nil},
		{"duplicate origin", "GET", "/v1/wallets/me", origin, "", "", func(r *http.Request) { r.Header.Add("Origin", origin) }},
		{"cookie", "GET", "/v1/wallets/me", origin, "", "", func(r *http.Request) { r.Header.Set("Cookie", "synthetic=value") }},
		{"cross-site without origin", "GET", "/v1/wallets/me", "", "", "", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }},
		{"unknown route", "OPTIONS", "/v1/unknown", origin, "GET", "", nil},
		{"wrong route method", "OPTIONS", "/v1/wallets/me", origin, "POST", "", nil},
		{"implicit head", "OPTIONS", "/v1/wallets/me", origin, "HEAD", "", nil},
		{"wrong actual method", "DELETE", "/v1/wallets/me", origin, "", "", nil},
		{"unknown requested header", "OPTIONS", "/v1/wallets/me", origin, "GET", "x-actor", nil},
		{"duplicate requested header", "OPTIONS", "/v1/wallets/me", origin, "GET", "authorization, Authorization", nil},
		{"duplicate method", "OPTIONS", "/v1/wallets/me", origin, "GET", "", func(r *http.Request) { r.Header.Add("Access-Control-Request-Method", "GET") }},
		{"preflight bearer", "OPTIONS", "/v1/wallets/me", origin, "GET", "", func(r *http.Request) { r.Header.Set("Authorization", "Bearer synthetic") }},
		{"preflight cookie", "OPTIONS", "/v1/wallets/me", origin, "GET", "", func(r *http.Request) { r.Header.Set("Cookie", "synthetic=value") }},
		{"private network", "OPTIONS", "/v1/wallets/me", origin, "GET", "", func(r *http.Request) { r.Header.Set("Access-Control-Request-Private-Network", "true") }},
		{"actual preflight metadata", "GET", "/v1/wallets/me", origin, "GET", "", nil},
		{"originless preflight", "OPTIONS", "/v1/wallets/me", "", "GET", "", nil},
		{"health not exposed", "GET", "/health", origin, "", "", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, tc.target, nil)
			if tc.source != "" {
				r.Header.Set("Origin", tc.source)
			}
			if tc.requested != "" {
				r.Header.Set("Access-Control-Request-Method", tc.requested)
			}
			if tc.headers != "" {
				r.Header.Set("Access-Control-Request-Headers", tc.headers)
			}
			if tc.change != nil {
				tc.change(r)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != 403 || w.Header().Get("Access-Control-Allow-Origin") != "" || w.Header().Get("Access-Control-Allow-Credentials") != "" {
				t.Fatalf("unexpected admission: %d %v", w.Code, w.Header())
			}
		})
	}
	r := httptest.NewRequest("GET", "/v1/wallets/me", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 401 || w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("native behavior changed")
	}
}

func TestBrowserOriginsRejectNoncanonicalConfiguration(t *testing.T) {
	for _, raw := range []string{"*", "null", "http://localhost:8081", "http://localhost:8082", "http://localhost:8083", "http://127.0.0.1:8081", "http://127.0.0.1:13000", "http://localhost:13001", "http://customer.bthwani.localhost:8081,http://customer.bthwani.localhost:8081", "https://example.invalid:8081", "http://example.invalid:8081", "http://localhost", "http://localhost:0", "http://localhost:80", "http://127.0.0.1:80", "http://localhost:65536", "http://localhost:08081", "http://localhost:8081/", "http://localhost:8081?", "http://localhost:8081#", "http://user@localhost:8081", "http://localhost:8081,http://localhost:8081", "http://localhost:8081,", " http://localhost:8081",
		"http://customer.bthwani.localhost:8081,http://customer.bthwani.localhost:9081", "http://merchant.bthwani.localhost:8082,http://merchant.bthwani.localhost:9082", "http://captain.bthwani.localhost:8083,http://captain.bthwani.localhost:9083"} {
		if h, err := NewHandler(new(sql.DB), "http://127.0.0.1:3302", "http://127.0.0.1:8080", false, raw, ""); err == nil || h != nil {
			t.Errorf("admitted %q", raw)
		}
	}
}

func TestBrowserOriginsOneScopePerRole(t *testing.T) {
	const all = "http://customer.bthwani.localhost:8081,http://merchant.bthwani.localhost:8082,http://captain.bthwani.localhost:8083,http://localhost:13000"
	origins, err := parseBrowserOrigins(all)
	if err != nil || len(origins) != 4 {
		t.Fatalf("four-role admission: %v", err)
	}
	for _, c := range []struct {
		origin string
		role   browserOriginRole
	}{
		{"http://customer.bthwani.localhost:8081", browserCustomer}, {"http://merchant.bthwani.localhost:8082", browserMerchant}, {"http://captain.bthwani.localhost:8083", browserCaptain}, {"http://localhost:13000", browserOperator},
	} {
		if origins[c.origin] != c.role {
			t.Fatalf("wrong role for %s", c.origin)
		}
	}
	// A single alternate explicit development port remains valid. It must not
	// create a second authority scope for the same role alongside the original.
	if origins, err := parseBrowserOrigins("http://customer.bthwani.localhost:9081"); err != nil || origins["http://customer.bthwani.localhost:9081"] != browserCustomer {
		t.Fatal("single explicit port rejected", err)
	}
	if origins, err := parseBrowserOrigins(""); err != nil || len(origins) != 0 {
		t.Fatal("default denial changed", err)
	}
}

func TestIsolatedBrowserWalletGrantsUseExactRouteRoleAndRecheck(t *testing.T) {
	const customer = "http://customer.bthwani.localhost:8081"
	const captain = "http://captain.bthwani.localhost:8083"
	grant := "Bearer " + base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	native := "Bearer " + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for _, tc := range []struct{ origin, path, role, operation string }{
		{customer, "/v1/wallets/me", "customer", "getCurrentCustomerWalletBalance"},
		{customer, "/v1/wallets/me/transactions", "customer", "listCurrentCustomerWalletTransactions"},
		{customer, "/v1/wallets/me/order-payment-allocations/checkout-0001", "customer", "getCurrentCustomerOrderPaymentAllocation"},
		{captain, "/v1/captains/me/personal-funding", "captain", "getCurrentCaptainPersonalFundingBalance"},
		{captain, "/v1/captains/me/personal-funding/transactions", "captain", "listCurrentCaptainPersonalFundingTransactions"},
		{captain, "/v1/captains/me/cod-coverage", "captain", "getCurrentCaptainCodCoverage"},
		{captain, "/v1/captains/me/cod-holds/assign-0001", "captain", "getCurrentCaptainCodHold"},
	} {
		for _, mode := range []string{"valid", "wrong-operation", "wrong-role", "revoked", "foreign-origin", "native", "preflight"} {
			t.Run(tc.operation+"/"+mode, func(t *testing.T) {
				calls, reads := 0, 0
				peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					calls++
					if r.URL.Path != "/v1/internal/browser/owner-session" || r.Method != "GET" ||
						r.Header.Get("Authorization") != grant || r.Header.Get("X-Bthwani-Owner-Operation") != tc.operation ||
						r.Header.Get("Cookie") != "" || r.Header.Get("Origin") != "" {
						t.Error("wrong grant peer request")
					}
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					if mode == "wrong-operation" || (mode == "revoked" && calls == 2) {
						w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
						w.WriteHeader(401)
						fmt.Fprint(w, "{\"error\":\"UNAUTHORIZED\"}")
						return
					}
					role := tc.role
					if mode == "wrong-role" {
						if role == "customer" {
							role = "captain"
						} else {
							role = "customer"
						}
					}
					fmt.Fprintf(w, "{\"actorId\":\"actor-a\",\"role\":%q,\"sessionExpiresAt\":%q}", role, time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano))
				}))
				defer peer.Close()
				// The balance/history callbacks are synthetic owner read
				// fixtures: this test proves wire admission, not SQL persistence.
				mux := newWalletReadRoutes(fixtureOwnerPeers(t, peer.URL),
					func(_ context.Context, a string) (walletAmounts, error) {
						reads++
						if a != "actor-a" {
							t.Fatal("foreign ledger")
						}
						return walletAmounts{"10", "9"}, nil
					},
					func(_ context.Context, a, role string, _ *historyCursor) (fundingHistory, error) {
						reads++
						if a != "actor-a" || role != tc.role {
							t.Fatal("foreign ledger history")
						}
						return fundingHistory{ActorID: a, Currency: "YER", Items: []fundingTransaction{}}, nil
					},
					nil,
					func(_ context.Context, a, checkout string) (allocationReadback, error) {
						reads++
						return allocationReadback{ActorID: a, CheckoutID: checkout}, nil
					},
					func(_ context.Context, a string) (string, error) {
						reads++
						if a != "actor-a" {
							t.Fatal("foreign funding")
						}
						return "7", nil
					})
				mountCaptainCodReadRoutes(mux, fixtureOwnerPeers(t, peer.URL).identity,
					func(_ context.Context, a string) (captainCodCoverage, error) {
						reads++
						if a != "actor-a" {
							t.Fatal("foreign COD coverage")
						}
						return captainCodCoverage{
							ActorID:                  a,
							Currency:                 "YER",
							PostedPersonalFundingYER: "1000",
							ActiveCodHoldYER:         "300",
							DebitedCodYER:            "200",
							AvailableCodCoverYER:     "500",
						}, nil
					},
					func(_ context.Context, a, assignment string) (captainCodHoldReadback, error) {
						reads++
						if a != "actor-a" || assignment != "assign-0001" {
							t.Fatal("foreign COD hold")
						}
						return captainCodHoldReadback{ActorID: a, AssignmentID: assignment}, nil
					})
				origins, err := parseBrowserOrigins(customer + "," + captain)
				if err != nil {
					t.Fatal(err)
				}
				method, source, token := "GET", tc.origin, grant
				want, wantCalls, wantReads := 200, 2, 1
				switch mode {
				case "wrong-operation":
					want, wantCalls, wantReads = 401, 1, 0
				case "wrong-role":
					want, wantCalls, wantReads = 403, 1, 0
				case "revoked":
					want, wantCalls = 401, 2
				case "foreign-origin":
					if source == customer {
						source = captain
					} else {
						source = customer
					}
					want, wantCalls, wantReads = 403, 0, 0
				case "native":
					token = native
					want, wantCalls, wantReads = 401, 0, 0
				case "preflight":
					method = "OPTIONS"
					want, wantCalls, wantReads = 204, 0, 0
				}
				r := httptest.NewRequest(method, tc.path, nil)
				r.Header.Set("Origin", source)
				if method == "OPTIONS" {
					r.Header.Set("Access-Control-Request-Method", "GET")
					r.Header.Set("Access-Control-Request-Headers", "authorization")
				} else {
					r.Header.Set("Authorization", token)
					r.Header.Set("X-Bthwani-Owner-Operation", "getCurrentCaptainStanding")
				}
				w := httptest.NewRecorder()
				walletTransport(mux, origins).ServeHTTP(w, r)
				if w.Code != want || reads != wantReads || calls != wantCalls {
					t.Fatalf("status=%d calls=%d reads=%d body=%s", w.Code, calls, reads, w.Body.String())
				}
				if want != 200 && strings.Contains(w.Body.String(), "actor-a") {
					t.Fatal("denial disclosed actor")
				}
				if mode != "foreign-origin" && w.Header().Get("Access-Control-Allow-Origin") != source {
					t.Fatal("CORS mismatch")
				}
				if method == "GET" && mode != "foreign-origin" && w.Header().Get("Access-Control-Expose-Headers") != "WWW-Authenticate" {
					t.Fatal("browser cannot verify refusal challenge")
				}
			})
		}
	}
}

/*
The independent test oracle for private WLT transport. The role matrix and
target matrix must exercise the same complete contract, including resource
validation. This is test data, not a second serving route registry.
*/
type browserContractCase struct {
	role         int
	method, path string
	history      bool
	invalidPath  string
}

func browserContractCases() []browserContractCase {
	return []browserContractCase{
		{0, "GET", "/v1/wallets/me", false, ""},
		{0, "GET", "/v1/wallets/me/transactions", true, ""},
		{0, "GET", "/v1/wallets/me/order-payment-allocations/checkout-0001", false, "/v1/wallets/me/order-payment-allocations/short"},
		{1, "GET", "/v1/captains/me/personal-funding", false, ""},
		{1, "GET", "/v1/captains/me/personal-funding/transactions", true, ""},
		{1, "GET", "/v1/captains/me/cod-coverage", false, ""},
		{1, "GET", "/v1/captains/me/cod-holds/assign-0001", false, "/v1/captains/me/cod-holds/short"},
		{2, "GET", "/v1/merchants/stores/store-a/commercial-agreement", false, "/v1/merchants/stores/STORE-A/commercial-agreement"},
		{2, "POST", merchantDecisionPath, false, "/v1/merchants/stores/STORE-A/commercial-agreement/decisions"},
		{3, "GET", "/v1/operators/stores/store-a/commercial-agreement", false, "/v1/operators/stores/STORE-A/commercial-agreement"},
		{3, "POST", proposalPath, false, "/v1/operators/stores/STORE-A/commercial-agreement/proposals"},
		{3, "POST", financeDecisionPath, false, "/v1/operators/stores/STORE-A/commercial-agreement/decisions"},
	}
}

func browserContractOrigins() []string {
	return []string{
		"http://customer.bthwani.localhost:8081",
		"http://captain.bthwani.localhost:8083",
		"http://merchant.bthwani.localhost:8082",
		"http://localhost:13000",
	}
}

// Exercise every contract operation against each direct browser role.
// Preflight never grants authority; exact origins, methods and credentials
// must all be independently admitted by the original owner boundary.
func TestDirectBrowserRoleRouteMatrix(t *testing.T) {
	origins := browserContractOrigins()
	h, err := NewHandler(new(sql.DB), "http://127.0.0.1:1", "http://127.0.0.1:2", false, strings.Join(origins, ","), "")
	if err != nil {
		t.Fatal(err)
	}
	for i, origin := range origins {
		for _, route := range browserContractCases() {
			t.Run(origin+"/"+route.method+route.path, func(t *testing.T) {
				wrongMethod := "POST"
				if route.method == "POST" {
					wrongMethod = "GET"
				}
				for _, mode := range []string{"preflight", "missing", "native", "cookie", "wrong-preflight-method", "head-preflight", "wrong-actual-method", "head-actual"} {
					method, requested := route.method, ""
					switch mode {
					case "preflight":
						method, requested = "OPTIONS", route.method
					case "wrong-preflight-method":
						method, requested = "OPTIONS", wrongMethod
					case "head-preflight":
						method, requested = "OPTIONS", "HEAD"
					case "wrong-actual-method":
						method = wrongMethod
					case "head-actual":
						method = "HEAD"
					}
					r := httptest.NewRequest(method, route.path, nil)
					r.Header.Set("Origin", origin)
					if requested != "" {
						r.Header.Set("Access-Control-Request-Method", requested)
						r.Header.Set("Access-Control-Request-Headers", "authorization,content-type")
					}
					if mode == "native" {
						r.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 43))
					}
					if mode == "cookie" {
						r.Header.Set("Cookie", "synthetic=value")
					}
					rec := httptest.NewRecorder()
					h.ServeHTTP(rec, r)
					want, allow := 403, ""
					if i == route.role {
						switch mode {
						case "preflight":
							want, allow = 204, origin
						case "missing", "native":
							want, allow = 401, origin
						}
					}
					if rec.Code != want || rec.Header().Get("Access-Control-Allow-Origin") != allow || rec.Header().Get("Access-Control-Allow-Credentials") != "" {
						t.Fatalf("%s: status=%d expected=%d headers=%v", mode, rec.Code, want, rec.Header())
					}
					if want == 204 && (rec.Body.Len() != 0 || rec.Header().Get("Access-Control-Allow-Methods") != route.method ||
						rec.Header().Get("Access-Control-Allow-Headers") != "Authorization, Cache-Control, Content-Type" ||
						rec.Header().Get("Vary") != browserVary || rec.Header().Get("Cache-Control") != "no-store") {
						t.Fatalf("incorrect preflight metadata: %v", rec.Header())
					}
					if want == 401 && (rec.Header().Get("WWW-Authenticate") != "Bearer realm=\"wlt\"" ||
						rec.Header().Get("Access-Control-Expose-Headers") != "WWW-Authenticate") {
						t.Fatalf("incorrect direct denial metadata: %v", rec.Header())
					}
				}
			})
		}
	}
}

// The Operator's original relying-party origin may invoke only the three
// Finance routes, and the receiving owner still verifies each grant and
// distinct DSH standing. These executor callbacks prove dispatch, not SQL.
func TestDirectOperatorBrowserAgreementGrants(t *testing.T) {
	const origin = "http://localhost:13000"
	grant := "Bearer " + strings.Repeat("A", 91)
	delegated := "B" + strings.Repeat("A", 90)
	for _, op := range []struct {
		operation          agreementOperation
		method, path, body string
	}{
		{financeReview, "GET", "/v1/operators/stores/store-a/commercial-agreement", ""},
		{financeProposal, "POST", proposalPath, proposalBody},
		{financeDecision, "POST", financeDecisionPath, strings.Replace(validDecisionBody, "ACCEPTED", "FINANCE_APPROVED", 1)},
	} {
		for _, mode := range []string{"admitted", "revoked", "wrong-operation", "permission-denied", "foreign-origin"} {
			t.Run(string(op.operation)+"/"+mode, func(t *testing.T) {
				checks, standings, effects := 0, 0, 0
				peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("Cache-Control", "no-store")
					switch r.URL.Path {
					case "/v1/internal/browser/owner-session":
						checks++
						if r.Header.Get("Authorization") != grant || r.Header.Get("X-Bthwani-Owner-Operation") != string(op.operation) {
							t.Error("incorrect Finance grant")
						}
						if mode == "wrong-operation" || (mode == "revoked" && checks > 1) {
							writeIdentityRejectionFixture(w, 401)
							return
						}
						if mode == "permission-denied" {
							w.WriteHeader(403)
							fmt.Fprint(w, "{\"error\":\"FORBIDDEN\"}")
							return
						}
						fmt.Fprintf(w, "{\"actorId\":\"operator-one\",\"role\":\"operator\",\"permission\":\"finance\",\"sessionExpiresAt\":%q,\"standingGrant\":%q}", time.Now().Add(20*time.Second).UTC().Format(time.RFC3339Nano), delegated)
					case "/v1/operators/stores/store-a/financial-standing":
						standings++
						if r.Header.Get("Authorization") != "Bearer "+delegated || r.Header.Get("X-Bthwani-Owner-Operation") != "" {
							t.Error("incorrect delegated standing")
						}
						fmt.Fprint(w, "{\"actorId\":\"operator-one\",\"storeId\":\"store-a\",\"relation\":\"DIRECT\",\"ownerActorId\":\"merchant-one\"}")
					default:
						t.Error("unexpected owner route")
						w.WriteHeader(404)
					}
				}))
				defer peer.Close()
				peers, err := newOwnerPeers(peer.URL, peer.URL, false)
				if err != nil {
					t.Fatal(err)
				}
				mux := newWalletReadRoutes(peers, nil, nil, func(_ context.Context, store string) (agreementResult, error) {
					effects++
					if store != "store-a" {
						t.Fatal("foreign Store")
					}
					return agreementResult{StoreID: store}, nil
				}, nil, nil)
				verify := func(ctx context.Context, token, store string, operation agreementOperation) error {
					authority, err := agreementCommandAuthority(peers, token, store, operation)
					if err != nil {
						return err
					}
					actor, standing, err := authority.current(ctx)
					if err != nil {
						return err
					}
					if actor.ActorID != "operator-one" || standing.StoreID != "store-a" || standing.OwnerActorID != "merchant-one" {
						t.Fatal("foreign authority")
					}
					effects++
					return nil
				}
				mountAgreementCommandRoutes(mux, nil, func(ctx context.Context, token string, d AgreementDecision) (string, time.Time, error) {
					if err := verify(ctx, token, d.StoreID, financeDecision); err != nil {
						return "", time.Time{}, err
					}
					return "RECORDED", time.Now().Add(time.Minute), nil
				}, func(ctx context.Context, token string, p AgreementProposal) (AgreementProposalReceipt, time.Time, error) {
					if err := verify(ctx, token, p.StoreID, financeProposal); err != nil {
						return AgreementProposalReceipt{}, time.Time{}, err
					}
					return AgreementProposalReceipt{Version: p.ExpectedVersion + 1}, time.Now().Add(time.Minute), nil
				})
				origins, err := parseBrowserOrigins(origin + ",http://merchant.bthwani.localhost:8082")
				if err != nil {
					t.Fatal(err)
				}
				r := httptest.NewRequest(op.method, op.path, strings.NewReader(op.body))
				if op.method == "POST" {
					r.Header.Set("Content-Type", "application/json")
				}
				r.Header.Set("Authorization", grant)
				r.Header.Set("Origin", origin)
				if mode == "foreign-origin" {
					r.Header.Set("Origin", "http://merchant.bthwani.localhost:8082")
				}
				rec := httptest.NewRecorder()
				walletTransport(mux, origins).ServeHTTP(rec, r)
				want := 200
				switch mode {
				case "revoked", "wrong-operation":
					want = 401
				case "permission-denied", "foreign-origin":
					want = 403
				}
				if rec.Code != want {
					t.Fatalf("status=%d want=%d: %s", rec.Code, want, rec.Body.String())
				}
				if mode == "admitted" {
					if effects != 1 || checks < 2 || standings < 1 {
						t.Fatalf("effect=%d checks=%d standing=%d", effects, checks, standings)
					}
				} else if effects != 0 {
					t.Fatal("denied authority reached financial executor")
				}
				if mode == "foreign-origin" && checks != 0 {
					t.Fatal("foreign transport reached Identity")
				}
			})
		}
	}
}

// The registered owner operation admits the same target in preflight and actual requests.
func TestWalletRouteTargetAdmissionMatchesPreflight(t *testing.T) {
	origins := browserContractOrigins()
	var peerCalls atomic.Int32
	peerHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peerCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("WWW-Authenticate", "Bearer realm=\"identity\"")
		w.WriteHeader(http.StatusUnauthorized)
		fmt.Fprint(w, "{\"error\":\"UNAUTHORIZED\"}")
	})
	identity := httptest.NewServer(peerHandler)
	defer identity.Close()
	dsh := httptest.NewServer(peerHandler)
	defer dsh.Close()
	h, err := NewHandler(new(sql.DB), identity.URL, dsh.URL, false, strings.Join(origins, ","), "")
	if err != nil {
		t.Fatal(err)
	}
	assertRefused := func(t *testing.T, method, target, origin string) {
		t.Helper()
		body := ""
		if method == http.MethodPost {
			switch {
			case strings.Contains(target, "/proposals"):
				body = proposalBody
			case strings.HasPrefix(target, "/v1/operators/"):
				body = strings.Replace(validDecisionBody, "ACCEPTED", "FINANCE_APPROVED", 1)
			default:
				body = validDecisionBody
			}
		}
		for _, browser := range []bool{false, true} {
			actual := httptest.NewRequest(method, target, strings.NewReader(body))
			size := 32
			if browser {
				size = 68
				actual.Header.Set("Origin", origin)
			}
			actual.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(make([]byte, size)))
			if body != "" {
				actual.Header.Set("Content-Type", "application/json")
			}
			result := httptest.NewRecorder()
			h.ServeHTTP(result, actual)
			if result.Code != http.StatusBadRequest || strings.TrimSpace(result.Body.String()) != "{\"error\":\"INVALID_REQUEST\"}" {
				t.Errorf("actual target=%q browser=%t status=%d body=%s", target, browser, result.Code, result.Body.String())
			}
		}
	}
	cursor := makeHistoryCursor(fundingTransaction{FundingID: "funding-0001", PostedAt: time.Date(2026, 11, 20, 1, 2, 3, 123456000, time.UTC)})
	for _, route := range browserContractCases() {
		t.Run(route.method+" "+route.path, func(t *testing.T) {
			for _, query := range []string{"", "?", "?actorId=foreign", "?cursor=" + cursor, "?cursor=" + cursor + "&cursor=" + cursor, "?%63ursor=" + cursor, "?cursor=" + cursor + "&actorId=foreign"} {
				valid := query == "" || (route.history && query == "?cursor="+cursor)
				r := httptest.NewRequest(http.MethodOptions, route.path+query, nil)
				r.Header.Set("Origin", origins[route.role])
				r.Header.Set("Access-Control-Request-Method", route.method)
				r.Header.Set("Access-Control-Request-Headers", "authorization")
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, r)
				want, allow := 403, ""
				if valid {
					want, allow = 204, origins[route.role]
				}
				if rec.Code != want || rec.Header().Get("Access-Control-Allow-Origin") != allow {
					t.Errorf("preflight query=%q status=%d want=%d origin=%q", query, rec.Code, want, rec.Header().Get("Access-Control-Allow-Origin"))
				}
				if !valid {
					assertRefused(t, route.method, route.path+query, origins[route.role])
				}
			}
		})
	}
	for _, route := range browserContractCases() {
		if route.invalidPath == "" {
			continue
		}
		t.Run("target "+route.invalidPath, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodOptions, route.invalidPath, nil)
			r.Header.Set("Origin", origins[route.role])
			r.Header.Set("Access-Control-Request-Method", route.method)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, r)
			if rec.Code != 403 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Errorf("invalid resource preflight: %d", rec.Code)
			}
			assertRefused(t, route.method, route.invalidPath, origins[route.role])
		})
	}
	if peerCalls.Load() != 0 {
		t.Fatalf("preflight or invalid target reached an owner: %d", peerCalls.Load())
	}
}

func TestNativeRegistrationOwnsBrowserRouteScope(t *testing.T) {
	const origin = "http://customer.bthwani.localhost:8081"
	routes := newWalletRoutes()
	calls := 0
	fixture := func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusNoContent)
	}
	// Synthetic handlers test native matching and browser metadata, not
	// Identity permission or any financial effect.
	routes.HandleFunc("GET /v1/native-only", fixture)
	routes.mountBrowser("GET /v1/scoped/{id}", browserCustomer, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) { fixture(w, r) })
	origins, err := parseBrowserOrigins(origin)
	if err != nil {
		t.Fatal(err)
	}
	handler := walletTransport(routes, origins)
	for _, tc := range []struct {
		method, target, source, requested string
		want, calls                       int
	}{
		{"GET", "/v1/native-only", "", "", 204, 1},
		{"GET", "/v1/native-only", origin, "", 403, 0},
		{"OPTIONS", "/v1/native-only", origin, "GET", 403, 0},
		{"OPTIONS", "/v1/scoped/item", origin, "GET", 204, 0},
		{"OPTIONS", "/v1/scoped/item", origin, "HEAD", 403, 0},
		{"OPTIONS", "/v1/scoped/item", origin, "POST", 403, 0},
		{"GET", "/v1/scoped/item", origin, "", 401, 0},
		{"HEAD", "/v1/scoped/item", origin, "", 403, 0},
		{"HEAD", "/v1/scoped/item", "", "", 405, 0},
	} {
		r := httptest.NewRequest(tc.method, tc.target, nil)
		if tc.source != "" {
			r.Header.Set("Origin", tc.source)
		}
		if tc.requested != "" {
			r.Header.Set("Access-Control-Request-Method", tc.requested)
		}
		before := calls
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		if rec.Code != tc.want || calls-before != tc.calls {
			t.Fatalf("%s %s source=%q requested=%q: status=%d calls=%d", tc.method, tc.target, tc.source, tc.requested, rec.Code, calls-before)
		}
		if tc.want == 403 && rec.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatal("unscoped or wrong-method route inherited browser access")
		}
	}
}
