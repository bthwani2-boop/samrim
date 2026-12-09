package main

import (
	"database/sql"
	"encoding/base64"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func disableOwnerCapabilities(t *testing.T) {
	t.Helper()
	for _, flag := range []string{"DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "DSH_ENABLE_ISOLATED_CAPTAIN_STANDING", "DSH_ENABLE_ISOLATED_CAPTAIN_INTEREST", "DSH_ENABLE_ISOLATED_CUSTOMER_CART", "DSH_ENABLE_ISOLATED_EMPLOYEES"} {
		t.Setenv(flag, "false")
	}
}

func TestUnifiedOwnerTransportSharesLiveIdentityWithoutCaching(t *testing.T) {
	disableOwnerCapabilities(t)
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "true")
	t.Setenv("DSH_ENABLE_ISOLATED_CAPTAIN_STANDING", "true")
	t.Setenv("DSH_ENABLE_ISOLATED_CAPTAIN_INTEREST", "true")
	t.Setenv("DSH_ENABLE_ISOLATED_CUSTOMER_CART", "true")
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	t.Setenv("BTHWANI_ISOLATED_CONTAINER_MODE", "false")
	var connections, calls atomic.Int32
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	identity := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != "GET" || r.URL.Path != "/v1/sessions/current" || r.Header.Get("Authorization") != "Bearer "+token {
			t.Errorf("unexpected Identity decision: %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		w.WriteHeader(401)
		w.Write([]byte(`{"error":"UNAUTHORIZED"}`))
	}))
	identity.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			connections.Add(1)
		}
	}
	identity.Start()
	defer identity.Close()
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", identity.URL)
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const browser = "http://localhost:8082"
	h, err := isolatedOwnerHandler(t.Context(), db, "dsh_test_shared_transport", "127.0.0.1:8080", http.NotFoundHandler(), map[string]bool{browser: true})
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(h)
	defer server.Close()
	paths := []string{"/v1/stores/mine", "/v1/stores/store-a/availability", "/v1/operators/cities/sanaa/store-availability-policy", "/v1/captains/me/standing", "/v1/actors/me/notifications", "/v1/operators/captain-interest", "/v1/carts", "/v1/addresses", "/v1/customers/me/orders", "/v1/stores/store-a/orders", "/v1/operators/order-stage-targets/BTHWANI_CAPTAIN/CREATED"}
	for _, path := range paths {
		t.Run(path, func(t *testing.T) {
			before := calls.Load()
			preflight, err := http.NewRequest("OPTIONS", server.URL+path, nil)
			if err != nil {
				t.Fatal(err)
			}
			preflight.Header.Set("Origin", browser)
			preflight.Header.Set("Access-Control-Request-Method", "GET")
			preflight.Header.Set("Access-Control-Request-Headers", "authorization")
			resp, err := server.Client().Do(preflight)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != 204 || resp.Header.Get("Access-Control-Allow-Origin") != browser || calls.Load() != before {
				t.Fatalf("preflight did not preserve owner boundary: %d calls=%d", resp.StatusCode, calls.Load())
			}
			for n := 0; n < 2; n++ {
				req, err := http.NewRequest("GET", server.URL+path, nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Authorization", "Bearer "+token)
				resp, err := server.Client().Do(req)
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
				if resp.StatusCode != 401 || resp.Header.Get("Cache-Control") != "no-store" {
					t.Fatalf("owner denial changed: %d", resp.StatusCode)
				}
			}
			if calls.Load() != before+2 {
				t.Fatalf("current decisions were cached or bypassed: %d", calls.Load()-before)
			}
		})
	}
	if calls.Load() != int32(len(paths)*2) || connections.Load() != 1 {
		t.Fatalf("expected one reused transport and independent decisions, connections=%d calls=%d", connections.Load(), calls.Load())
	}
}
