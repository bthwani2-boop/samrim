package wallet

import (
	"context"
	"database/sql"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestBrowserTransportDefaultDeniesBeforeOwner(t *testing.T) {
	h, err := NewHandler(new(sql.DB), "http://127.0.0.1:3302", "http://127.0.0.1:8080", false, nil, "", "")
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

func TestBrowserTransportExactMountedRoutes(t *testing.T) {
	const origin = "http://localhost:8081"
	h, err := NewHandler(new(sql.DB), "http://127.0.0.1:3302", "http://127.0.0.1:8080", false, nil, origin+",http://localhost:8082", "")
	if err != nil {
		t.Fatal(err)
	}
	for _, route := range []struct{ method, target string }{
		{"GET", "/v1/wallets/me"},
		{"GET", "/v1/wallets/me/transactions"},
		{"GET", "/v1/wallets/me/order-payment-allocations/checkout-0001"},
		{"GET", "/v1/captains/me/personal-funding"},
		{"GET", "/v1/captains/me/personal-funding/transactions"},
		{"GET", "/v1/merchants/stores/store-a/commercial-agreement"},
		{"GET", "/v1/operators/stores/store-a/commercial-agreement"},
		{"POST", "/v1/merchants/stores/store-a/commercial-agreement/decisions"},
		{"POST", "/v1/operators/stores/store-a/commercial-agreement/decisions"},
		{"POST", "/v1/operators/stores/store-a/commercial-agreement/proposals"},
	} {
		t.Run(route.method+route.target, func(t *testing.T) {
			pre := httptest.NewRequest(http.MethodOptions, route.target, nil)
			pre.Header.Set("Origin", origin)
			pre.Header.Set("Access-Control-Request-Method", route.method)
			pre.Header.Set("Access-Control-Request-Headers", "authorization, cache-control, content-type")
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, pre)
			if rec.Code != 204 || rec.Body.Len() != 0 || rec.Header().Get("Access-Control-Allow-Origin") != origin ||
				rec.Header().Get("Access-Control-Allow-Methods") != route.method ||
				rec.Header().Get("Access-Control-Allow-Credentials") != "" ||
				rec.Header().Get("Vary") != browserVary || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("preflight did not retain exact transport admission: %d %v", rec.Code, rec.Header())
			}
			request := httptest.NewRequest(route.method, route.target, nil)
			request.Header.Set("Origin", origin)
			rec = httptest.NewRecorder()
			h.ServeHTTP(rec, request)
			if rec.Code != 401 || rec.Header().Get("Access-Control-Allow-Origin") != origin ||
				rec.Header().Get("Access-Control-Allow-Credentials") != "" {
				t.Fatalf("transport replaced owner authorization: %d %v", rec.Code, rec.Header())
			}
		})
	}
}

func TestBrowserTransportDenials(t *testing.T) {
	const origin = "http://localhost:8081"
	h, err := NewHandler(new(sql.DB), "http://127.0.0.1:3302", "http://127.0.0.1:8080", false, nil, origin, "")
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
	for _, raw := range []string{"*", "null", "https://example.invalid:8081", "http://example.invalid:8081", "http://localhost", "http://localhost:0", "http://localhost:80", "http://127.0.0.1:80", "http://localhost:65536", "http://localhost:08081", "http://localhost:8081/", "http://localhost:8081?", "http://localhost:8081#", "http://user@localhost:8081", "http://localhost:8081,http://localhost:8081", "http://localhost:8081,", " http://localhost:8081"} {
		if h, err := NewHandler(new(sql.DB), "http://127.0.0.1:3302", "http://127.0.0.1:8080", false, nil, raw, ""); err == nil || h != nil {
			t.Errorf("admitted %q", raw)
		}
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
				mux, err := newHandlerWithHistoryMode(peer.URL,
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
					}, false)
				if err != nil {
					t.Fatal(err)
				}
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
