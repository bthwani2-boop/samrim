package wallet

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAllocationReadbackRejectsUnauthorizedAndInvalidRequests(t *testing.T) {
	readMux := newWalletReadRoutes(fixtureAgreementPeers(t, "http://127.0.0.1:1"), func(context.Context, string) (walletAmounts, error) {
		t.Fatal("invalid request reached owner")
		return walletAmounts{}, nil
	}, nil, nil, nil, nil)
	h := walletTransport(readMux, nil)
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"GET", "/v1/wallets/me/order-payment-allocations/checkout-0001", 401},
		{"GET", "/v1/wallets/me/order-payment-allocations/short", 400},
		{"GET", "/v1/wallets/me/order-payment-allocations/checkout-0001?actorId=other", 400},
		{"POST", "/v1/wallets/me/order-payment-allocations/checkout-0001", 405},
	} {
		r := httptest.NewRecorder()
		h.ServeHTTP(r, httptest.NewRequest(tc.method, tc.path, nil))
		if r.Code != tc.status {
			t.Errorf("%s %s: got %d want %d", tc.method, tc.path, r.Code, tc.status)
		}
	}
}

func TestAllocationReadbackAdmitsOnlyExactOwnerEvidence(t *testing.T) {
	const actor = "customer-a"
	const checkout = "checkout-0001"
	const session = `{"actorId":"customer-a","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`
	token := "Bearer " + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for _, tc := range []struct {
		name   string
		change func(*allocationReadback)
		want   int
	}{
		{"mixed", func(*allocationReadback) {}, 200},
		{"absent", func(r *allocationReadback) { r.Allocation = nil }, 200},
		{"released", func(r *allocationReadback) { r.Allocation.State = "RELEASED" }, 200},
		{"maximum exact COD", func(r *allocationReadback) {
			r.Allocation.Method = "COD"
			r.Allocation.TotalYER = "9223372036854775807"
			r.Allocation.WalletYER = "0"
			r.Allocation.CashYER = r.Allocation.TotalYER
		}, 200},
		{"wallet only", func(r *allocationReadback) {
			r.Allocation.Method = "WALLET"
			r.Allocation.WalletYER = "3"
			r.Allocation.CashYER = "0"
		}, 200},
		{"foreign actor", func(r *allocationReadback) { r.ActorID = "customer-b" }, 503},
		{"foreign absence", func(r *allocationReadback) { r.ActorID = "customer-b"; r.Allocation = nil }, 503},
		{"foreign checkout", func(r *allocationReadback) { r.CheckoutID = "checkout-0002" }, 503},
		{"invalid store", func(r *allocationReadback) { r.Allocation.StoreID = "Store-a" }, 503},
		{"wrong currency", func(r *allocationReadback) { r.Allocation.Currency = "USD" }, 503},
		{"invalid state", func(r *allocationReadback) { r.Allocation.State = "CAPTURED" }, 503},
		{"invalid method", func(r *allocationReadback) { r.Allocation.Method = "OTHER" }, 503},
		{"noncanonical amount", func(r *allocationReadback) { r.Allocation.TotalYER = "03" }, 503},
		{"negative amount", func(r *allocationReadback) { r.Allocation.WalletYER = "-1" }, 503},
		{"signed amount", func(r *allocationReadback) { r.Allocation.WalletYER = "+1" }, 503},
		{"overflow amount", func(r *allocationReadback) { r.Allocation.TotalYER = "9223372036854775808" }, 503},
		{"overflow sum", func(r *allocationReadback) {
			r.Allocation.TotalYER = "3"
			r.Allocation.WalletYER = "9223372036854775807"
			r.Allocation.CashYER = "9223372036854775807"
		}, 503},
		{"nonconservation", func(r *allocationReadback) { r.Allocation.CashYER = "1" }, 503},
		{"zero total", func(r *allocationReadback) {
			r.Allocation.TotalYER = "0"
			r.Allocation.WalletYER = "0"
			r.Allocation.CashYER = "0"
			r.Allocation.Method = "COD"
		}, 503},
		{"COD has wallet", func(r *allocationReadback) { r.Allocation.Method = "COD" }, 503},
		{"wallet has cash", func(r *allocationReadback) { r.Allocation.Method = "WALLET" }, 503},
		{"mixed no wallet", func(r *allocationReadback) { r.Allocation.WalletYER = "0"; r.Allocation.CashYER = "3" }, 503},
		{"mixed no cash", func(r *allocationReadback) { r.Allocation.WalletYER = "3"; r.Allocation.CashYER = "0" }, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/sessions/current" || r.Header.Get("Authorization") != token {
					t.Error("wrong Identity request")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				fmt.Fprint(w, session)
			}))
			defer identity.Close()
			expected := allocationReadback{ActorID: actor, CheckoutID: checkout,
				Allocation: &paymentAllocation{StoreID: "store-a", Method: "MIXED", TotalYER: "3", WalletYER: "1", CashYER: "2", Currency: "YER", State: "ALLOCATED"}}
			tc.change(&expected)
			calls := 0
			handler := newWalletReadRoutes(fixtureAgreementPeers(t, identity.URL), nil, nil, nil, func(_ context.Context, a, c string) (allocationReadback, error) {
				calls++
				if a != actor || c != checkout {
					t.Error("read scope changed")
				}
				return expected, nil
			}, nil)
			req := httptest.NewRequest("GET", "/v1/wallets/me/order-payment-allocations/"+checkout, nil)
			req.Header.Set("Authorization", token)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.want || calls != 1 || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d want=%d calls=%d body=%s", rec.Code, tc.want, calls, rec.Body.String())
			}
			if tc.want == 200 {
				want, err := json.Marshal(expected)
				if err != nil || strings.TrimSpace(rec.Body.String()) != string(want) {
					t.Fatalf("readback=%s expected=%s", rec.Body.String(), want)
				}
			} else if strings.TrimSpace(rec.Body.String()) != `{"error":"OWNER_UNAVAILABLE"}` {
				t.Fatal("invalid owner evidence escaped")
			}
		})
	}
}
