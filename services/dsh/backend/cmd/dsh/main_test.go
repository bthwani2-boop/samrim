package main

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

func TestCustomerCartDockerOptInRequiresIsolatedContainerAndOwner(t *testing.T) {
	disableOwnerCapabilities(t)
	const address = "addr-00000000000000000000000000000001"
	const order = "/v1/stores/store-a/orders/order-00000000000000000000000000000001/preparation"
	// Exercise the serving composition, not only the individual handlers.
	// Every private read in the Cart/Orders owner group must be absent without
	// opt-in and require current Identity when the isolated group is admitted.
	readTargets := []string{
		"/v1/customers/me/multi-store-checkouts/operation-1",
		"/v1/carts",
		"/v1/carts/store-a",
		"/v1/carts/store-a/merchandise-estimate?expectedVersion=0",
		"/v1/carts/store-a/serviceability?addressId=" + address,
		"/v1/carts/store-a/checkout-intents",
		"/v1/carts/store-a/checkout-intents/operation-1",
		"/v1/customers/me/favorite-stores",
		"/v1/customers/me/favorite-stores/store-a",
		"/v1/addresses",
		"/v1/addresses/" + address,
		"/v1/customers/me/orders",
		"/v1/stores/store-a/orders",
		order,
	}
	assertReads := func(t *testing.T, h http.Handler, status int) {
		t.Helper()
		for _, target := range readTargets {
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target, nil))
			if rec.Code != status {
				t.Errorf("GET %s: got %d, want %d", target, rec.Code, status)
			}
			if status == http.StatusUnauthorized && (rec.Header().Get("Cache-Control") != "no-store" || rec.Header().Get("WWW-Authenticate") == "") {
				t.Errorf("GET %s: missing private rejection headers: %v", target, rec.Header())
			}
		}
	}
	public := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	})
	for _, flag := range []string{"", "false"} {
		t.Run("disabled="+flag, func(t *testing.T) {
			t.Setenv("DSH_ENABLE_ISOLATED_CUSTOMER_CART", flag)
			h, err := isolatedOwnerHandler(t.Context(), nil, "dsh", ":8080", public, nil)
			if err != nil {
				t.Fatal(err)
			}
			assertReads(t, h, http.StatusTeapot)
		})
	}

	db, err := sql.Open("postgres", "postgres://fake:fake@127.0.0.1:1/synthetic?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	t.Setenv("DSH_ENABLE_ISOLATED_CUSTOMER_CART", "true")
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", "https://identity:3343")
	t.Setenv("DSH_DB_HOST", "postgres")
	t.Setenv("REF_POSTGRES_DB", "bthwani_dsh_dev")
	for _, tc := range []struct {
		name, isolated, container, schema, addr string
		allowed                                 bool
	}{
		{"isolated Docker", "true", "true", "dsh_test_cart_docker", "0.0.0.0:8080", true},
		{"missing isolation", "", "true", "dsh_test_cart_docker", "0.0.0.0:8080", false},
		{"missing container approval", "true", "", "dsh_test_cart_docker", "0.0.0.0:8080", false},
		{"protected schema", "true", "true", "dsh", "0.0.0.0:8080", false},
		{"arbitrary listener", "true", "true", "dsh_test_cart_docker", "0.0.0.0:9090", false},
		{"unspecified listener", "true", "true", "dsh_test_cart_docker", ":8080", false},
		{"untrusted Docker verifier", "true", "true", "dsh_test_cart_docker", "0.0.0.0:8080", false},
		{"loopback mode", "true", "", "dsh_test_cart_docker", "127.0.0.1:8080", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("BTHWANI_ISOLATED_TEST_MODE", tc.isolated)
			t.Setenv("BTHWANI_ISOLATED_CONTAINER_MODE", tc.container)
			if tc.name == "untrusted Docker verifier" {
				t.Setenv("DSH_IDENTITY_VERIFIER_URL", "https://outside.example")
			}
			h, err := isolatedOwnerHandler(t.Context(), db, tc.schema, tc.addr, public, nil)
			if !tc.allowed {
				if err == nil || h != nil {
					t.Fatal("unsafe Cart/Orders opt-in accepted")
				}
				return
			}
			if err != nil || h == nil {
				t.Fatalf("safe Cart/Orders opt-in refused: %v", err)
			}
			assertReads(t, h, http.StatusUnauthorized)
			for _, target := range []string{order, "/v1/customers/me/orders", "/v1/stores/store-a/orders"} {
				for _, method := range []string{http.MethodHead, http.MethodPost} {
					rec := httptest.NewRecorder()
					h.ServeHTTP(rec, httptest.NewRequest(method, target, nil))
					if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Cache-Control") != "no-store" {
						t.Errorf("%s %s: got %d %q", method, target, rec.Code, rec.Header().Get("Cache-Control"))
					}
				}
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, target+"?after=unexpected", nil))
				if rec.Code != http.StatusBadRequest || rec.Header().Get("Cache-Control") != "no-store" {
					t.Errorf("GET %s invalid cursor: got %d %q", target, rec.Code, rec.Header().Get("Cache-Control"))
				}
			}
		})
	}
}

func TestAvailabilityMountIsAbsentUnlessIsolatedAndExplicitlyEnabled(t *testing.T) {
	disableOwnerCapabilities(t)
	public := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusTeapot)
	})
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "false")
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "")
	h, err := isolatedOwnerHandler(t.Context(), nil, "dsh", os.Getenv("DSH_LISTEN_ADDR"), public, nil)
	if err != nil || h == nil {
		t.Fatalf("public-only default was not constructed: err=%v", err)
	}
	unchanged := httptest.NewRecorder()
	h.ServeHTTP(unchanged, httptest.NewRequest("GET", "/v1/stores/store-1/availability", nil))
	if unchanged.Code != http.StatusTeapot {
		t.Fatalf("non-opted-in request no longer uses existing public handler: %d", unchanged.Code)
	}
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "false")
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "true")
	t.Setenv("DSH_LISTEN_ADDR", "127.0.0.1:18080")
	for _, c := range []struct {
		name, isolated, schema, identity string
	}{
		{"protected schema", "true", "dsh", "http://127.0.0.1:3302"},
		{"missing isolation", "", "dsh_test_a02", "http://127.0.0.1:3302"},
		{"empty synthetic suffix", "true", "dsh_test_", "http://127.0.0.1:3302"},
		{"untrusted Identity", "true", "dsh_test_a02", "http://identity:3302"},
	} {
		t.Run(c.name, func(t *testing.T) {
			t.Setenv("BTHWANI_ISOLATED_TEST_MODE", c.isolated)
			t.Setenv("DSH_IDENTITY_VERIFIER_URL", c.identity)
			if _, err := isolatedOwnerHandler(t.Context(), nil, c.schema, os.Getenv("DSH_LISTEN_ADDR"), public, nil); err == nil {
				t.Fatal("protected Store operation started outside a verified development boundary")
			}
		})
	}
}

func TestProtectedAvailabilityCannotBindWildcardAddress(t *testing.T) {
	disableOwnerCapabilities(t)
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "false")
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "true")
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", "http://127.0.0.1:3302")
	public := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	for _, addr := range []string{"", ":8080", "0.0.0.0:8080", "example.com:8080"} {
		t.Setenv("DSH_LISTEN_ADDR", addr)
		_, err := isolatedOwnerHandler(t.Context(), nil, "dsh_test_a02", os.Getenv("DSH_LISTEN_ADDR"), public, nil)
		if err == nil || !strings.Contains(err.Error(), "loopback") {
			t.Fatalf("unsafe address %q accepted or denied for the wrong reason: %v", addr, err)
		}
	}
}

func TestOptInHandlerForwardsPublicReadsAndProtectsStoreMutation(t *testing.T) {
	disableOwnerCapabilities(t)
	t.Setenv("DSH_LISTEN_ADDR", "127.0.0.1:18080")
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "false")
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "true")
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", "http://127.0.0.1:3302")
	// sql.Open does not connect. This proves router composition only; real
	// Identity and PostgreSQL persistence are tested separately end to end.
	db, err := sql.Open("postgres", "postgres://test:test@127.0.0.1:1/synthetic?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	public := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health" {
			t.Fatalf("private path leaked into the public discovery handler: %s", r.URL.Path)
		}
		w.WriteHeader(http.StatusNoContent)
	})
	handler, err := isolatedOwnerHandler(t.Context(), db, "dsh_test_a02", os.Getenv("DSH_LISTEN_ADDR"), public, map[string]bool{"http://127.0.0.1:18102": true})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"GET", "/health", 204},
		{"GET", "/v1/stores/store-1/availability", 401},
		{"PATCH", "/v1/stores/store-1/availability", 401},
		{"GET", "/v1/operators/cities/city-a/store-availability-policy", 401},
		{"PATCH", "/v1/operators/cities/city-a/store-availability-policy", 401},
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != tc.status {
			t.Fatalf("%s %s returned %d, expected %d", tc.method, tc.path, rec.Code, tc.status)
		}
	}
}

func TestProtectedStoreCorsDoesNotGrantAuthorization(t *testing.T) {
	disableOwnerCapabilities(t)
	t.Setenv("DSH_LISTEN_ADDR", "127.0.0.1:18080")
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "false")
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "true")
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", "http://127.0.0.1:3302")
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	const allowed = "http://127.0.0.1:18102"
	handler, err := isolatedOwnerHandler(t.Context(), db, "dsh_test_a02", os.Getenv("DSH_LISTEN_ADDR"), http.NotFoundHandler(), map[string]bool{allowed: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"GET", "PATCH"} {
		req := httptest.NewRequest(method, "/v1/stores/store-1/availability", nil)
		req.Header.Set("Origin", allowed)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != 401 || rec.Header().Get("Access-Control-Allow-Origin") != allowed ||
			rec.Header().Get("Access-Control-Allow-Credentials") != "" || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("unexpected allowed-origin denial: %d %v", rec.Code, rec.Header())
		}
	}
}

func TestCustomerCartContainerRejectsUnverifiedDatabaseTransport(t *testing.T) {
	disableOwnerCapabilities(t)
	t.Setenv("DSH_ENABLE_ISOLATED_CUSTOMER_CART", "true")
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	t.Setenv("BTHWANI_ISOLATED_CONTAINER_MODE", "true")
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", isolatedDSHVerifierURL)
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	fallback := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	for _, tc := range []struct{ name, host, database string }{
		{"foreign host", "outside.invalid", "bthwani_dsh_dev"},
		{"protected database", "postgres", "production"},
		{"empty database", "postgres", ""},
		{"empty host", "", "bthwani_dsh_dev"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("DSH_DB_HOST", tc.host)
			t.Setenv("REF_POSTGRES_DB", tc.database)
			h, err := isolatedOwnerHandler(t.Context(), db, "dsh_test_cart", "0.0.0.0:8080", fallback, nil)
			if h != nil || err == nil {
				t.Fatal("unverified database transport admitted cart, address and favorite routes")
			}
		})
	}
}

func TestDSHServingLifecycleDrainsBothListeners(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	seed := httptest.NewTLSServer(http.NotFoundHandler())
	defer seed.Close()
	entered := make(chan string, 2)
	release := make(chan struct{})
	defer func() {
		select {
		case <-release:
		default:
			close(release)
		}
	}()
	handler := func(name string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			entered <- name
			select {
			case <-release:
				_, _ = io.WriteString(w, name)
			case <-r.Context().Done():
			}
		})
	}
	public := &http.Server{Addr: "127.0.0.1:0", Handler: handler("public")}
	private := &http.Server{Addr: "127.0.0.1:0", Handler: handler("private"), TLSConfig: seed.TLS.Clone()}
	endpoints, err := bindDSHServers(public, private)
	if err != nil {
		t.Fatal(err)
	}
	defer public.Close()
	defer private.Close()
	served := make(chan error, 1)
	go func() { served <- serveDSH(ctx, endpoints, 3*time.Second) }()
	results := make(chan error, 2)
	request := func(client *http.Client, url, expected string) {
		r, err := client.Get(url)
		if err == nil {
			defer r.Body.Close()
			body, readErr := io.ReadAll(r.Body)
			if readErr != nil || r.StatusCode != 200 || string(body) != expected {
				err = errors.New("in-flight request not completed")
			}
		}
		results <- err
	}
	publicClient := &http.Client{Timeout: 4 * time.Second}
	defer publicClient.CloseIdleConnections()
	privateClient := seed.Client()
	privateClient.Timeout = 4 * time.Second
	go request(publicClient, "http://"+endpoints[0].listener.Addr().String(), "public")
	go request(privateClient, "https://"+endpoints[1].listener.Addr().String(), "private")
	seen := map[string]bool{}
	for range 2 {
		select {
		case name := <-entered:
			seen[name] = true
		case <-time.After(2 * time.Second):
			t.Fatal("both listeners did not accept requests")
		}
	}
	if !seen["public"] || !seen["private"] {
		t.Fatal("wrong listeners served")
	}
	cancel()
	for _, ep := range endpoints {
		deadline := time.Now().Add(2 * time.Second)
		for {
			conn, err := net.DialTimeout("tcp", ep.listener.Addr().String(), 50*time.Millisecond)
			if err != nil {
				break
			}
			conn.Close()
			if time.Now().After(deadline) {
				t.Fatal("listener still accepts connections")
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	select {
	case err := <-served:
		t.Fatalf("server returned before draining: %v", err)
	default:
	}
	close(release)
	for range 2 {
		select {
		case err := <-results:
			if err != nil {
				t.Fatal(err)
			}
		case <-time.After(4 * time.Second):
			t.Fatal("active request not drained")
		}
	}
	select {
	case err := <-served:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("lifecycle did not finish")
	}
}

func TestDSHServingLifecycleRollsBackPartialBind(t *testing.T) {
	occupied, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	probe, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := probe.Addr().String()
	probe.Close()
	endpoints, err := bindDSHServers(&http.Server{Addr: address}, &http.Server{Addr: occupied.Addr().String()})
	if err == nil || len(endpoints) != 0 {
		t.Fatal("partial bind accepted")
	}
	rebound, err := net.Listen("tcp4", address)
	if err != nil {
		t.Fatalf("public listener leaked: %v", err)
	}
	rebound.Close()
}

func TestDSHServingLifecycleFailureStopsPeer(t *testing.T) {
	public := &http.Server{Addr: "127.0.0.1:0"}
	private := &http.Server{Addr: "127.0.0.1:0"}
	endpoints, err := bindDSHServers(public, private)
	if err != nil {
		t.Fatal(err)
	}
	defer public.Close()
	defer private.Close()
	if err := endpoints[1].listener.Close(); err != nil {
		t.Fatal(err)
	}
	if err := serveDSH(t.Context(), endpoints, time.Second); err == nil {
		t.Fatal("unexpected listener failure accepted")
	}
	if conn, err := net.DialTimeout("tcp", endpoints[0].listener.Addr().String(), time.Second); err == nil {
		conn.Close()
		t.Fatal("public peer remained listening")
	}
}

func TestDSHServingLifecycleBoundsUnfinishedRequest(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	entered, interrupted := make(chan struct{}), make(chan struct{})
	public := &http.Server{Addr: "127.0.0.1:0", Handler: http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		close(entered)
		<-r.Context().Done()
		close(interrupted)
	})}
	endpoints, err := bindDSHServers(public, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer public.Close()
	served := make(chan error, 1)
	go func() { served <- serveDSH(ctx, endpoints, 50*time.Millisecond) }()
	client := &http.Client{Timeout: 3 * time.Second}
	defer client.CloseIdleConnections()
	response := make(chan error, 1)
	go func() {
		r, err := client.Get("http://" + endpoints[0].listener.Addr().String())
		if r != nil {
			r.Body.Close()
		}
		response <- err
	}()
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("request did not enter")
	}
	cancel()
	select {
	case err := <-served:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected shutdown deadline, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("unbounded shutdown")
	}
	select {
	case <-interrupted:
	case <-time.After(time.Second):
		t.Fatal("unfinished connection retained")
	}
	select {
	case err := <-response:
		if err == nil {
			t.Fatal("interrupted request reported success")
		}
	case <-time.After(time.Second):
		t.Fatal("client did not observe interruption")
	}
}

func TestStoreAvailabilityContainerTransportRequiresExplicitVerifiedBoundary(t *testing.T) {
	disableOwnerCapabilities(t)
	good := map[string]string{
		"BTHWANI_ISOLATED_CONTAINER_MODE": "true",
		"DSH_IDENTITY_VERIFIER_URL":       isolatedDSHVerifierURL,
		"DSH_DB_HOST":                     "postgres",
		"REF_POSTGRES_DB":                 "bthwani_dsh_dev",
	}
	get := func(key string) string { return good[key] }
	if !isolatedAvailabilityTransport("0.0.0.0:8080", get) {
		t.Fatal("dedicated development container transport refused")
	}
	for _, db := range []string{"bthwani_refoundation", ownerschema.RegressionDatabase, "bthwani_identity_dev", "bthwani_wlt_dev"} {
		good["REF_POSTGRES_DB"] = db
		if isolatedAvailabilityTransport("0.0.0.0:8080", get) {
			t.Fatalf("foreign fixture container transport admitted for %s", db)
		}
	}
	good["REF_POSTGRES_DB"] = ownerschema.DevelopmentDatabase
	for _, addr := range []string{":8080", "0.0.0.0:9090", "192.0.2.10:8080", "[::]:8080", ""} {
		if isolatedAvailabilityTransport(addr, get) {
			t.Fatalf("unsafe listener %q admitted", addr)
		}
	}
	for _, key := range []string{"BTHWANI_ISOLATED_CONTAINER_MODE", "DSH_IDENTITY_VERIFIER_URL", "DSH_DB_HOST", "REF_POSTGRES_DB"} {
		saved := good[key]
		good[key] = "untrusted"
		if isolatedAvailabilityTransport("0.0.0.0:8080", get) {
			t.Fatalf("untrusted %s admitted", key)
		}
		good[key] = saved
	}
	for _, addr := range []string{"127.0.0.1:8080", "[::1]:8080"} {
		if !isolatedAvailabilityTransport(addr, func(string) string { return "" }) {
			t.Fatalf("loopback mode regressed: %s", addr)
		}
	}
	for key, value := range good {
		t.Setenv(key, value)
	}
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	t.Setenv("DSH_ENABLE_ISOLATED_MERCHANT_STANDING", "false")
	t.Setenv("DSH_ENABLE_ISOLATED_STORE_AVAILABILITY", "true")
	t.Setenv("DSH_LISTEN_ADDR", "0.0.0.0:8080")
	if handler, err := isolatedOwnerHandler(t.Context(), nil, "dsh_test_availability", os.Getenv("DSH_LISTEN_ADDR"), http.NotFoundHandler(), nil); handler != nil || err == nil {
		t.Fatal("unverified owner database admitted")
	}
}

func TestDSHServingLifecycleRefusesEmptyAndClosesCancelledStartup(t *testing.T) {
	if err := serveDSH(t.Context(), nil, time.Second); err == nil {
		t.Fatal("empty listener set accepted")
	}
	server := &http.Server{Addr: "127.0.0.1:0"}
	endpoints, err := bindDSHServers(server, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	addr := endpoints[0].listener.Addr().String()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err = serveDSH(ctx, endpoints, time.Second); err != nil {
		t.Fatal(err)
	}
	if conn, err := net.DialTimeout("tcp", addr, 100*time.Millisecond); err == nil {
		conn.Close()
		t.Fatal("cancelled startup retained listener")
	}
}

// The public serving path must reject an inadmissible listener before it
// attempts database access, even when every private feature is disabled.
func TestDSHServingRejectsUnadmittedListenerBeforeDatabase(t *testing.T) {
	t.Setenv("REF_POSTGRES_USER", "")
	t.Setenv("REF_POSTGRES_PASSWORD", "")
	t.Setenv("DSH_DB_SCHEMA", "dsh_test_dev")
	t.Setenv("BTHWANI_ISOLATED_TEST_MODE", "true")
	t.Setenv("BTHWANI_ISOLATED_CONTAINER_MODE", "")
	for _, addr := range []string{":8080", "0.0.0.0:8080", "[::]:8080", "192.0.2.10:8080", "localhost:8080", "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:http", "127.0.0.1:08080"} {
		t.Run(addr, func(t *testing.T) {
			t.Setenv("DSH_LISTEN_ADDR", addr)
			err := runDSH(context.Background(), "serve", "regression")
			if err == nil || !strings.Contains(err.Error(), "DSH development listener") {
				t.Fatalf("listener %q not rejected before database access: %v", addr, err)
			}
		})
	}
}

func TestDSHServingAddressAdmission(t *testing.T) {
	for _, tc := range []struct {
		name, address, container, isolated, schema, database, dbHost, verifier, want string
	}{
		{"default local", "", "", "", "dsh", "", "", "", "127.0.0.1:8080"},
		{"explicit local", "127.0.0.1:18080", "false", "", "dsh", "", "", "", "127.0.0.1:18080"},
		{"IPv6 local", "[::1]:65535", "", "", "dsh", "", "", "", "[::1]:65535"},
		{"exact Docker", "0.0.0.0:8080", "true", "true", "dsh_test_dev", "bthwani_dsh_dev", "postgres", isolatedDSHVerifierURL, "0.0.0.0:8080"},
		{"implicit Docker bind", "", "true", "true", "dsh_test_dev", "bthwani_dsh_dev", "postgres", isolatedDSHVerifierURL, ""},
		{"wrong Docker port", "0.0.0.0:8081", "true", "true", "dsh_test_dev", "bthwani_dsh_dev", "postgres", isolatedDSHVerifierURL, ""},
		{"local in Docker", "127.0.0.1:8080", "true", "true", "dsh_test_dev", "bthwani_dsh_dev", "postgres", isolatedDSHVerifierURL, ""},
		{"missing isolation", "0.0.0.0:8080", "true", "", "dsh_test_dev", "bthwani_dsh_dev", "postgres", isolatedDSHVerifierURL, ""},
		{"protected schema", "0.0.0.0:8080", "true", "true", "dsh", "bthwani_dsh_dev", "postgres", isolatedDSHVerifierURL, ""},
		{"maximum schema", "0.0.0.0:8080", "true", "true", "dsh_test_" + strings.Repeat("a", 54), "bthwani_dsh_dev", "postgres", isolatedDSHVerifierURL, "0.0.0.0:8080"},
		{"truncated schema", "0.0.0.0:8080", "true", "true", "dsh_test_" + strings.Repeat("a", 55), "bthwani_dsh_dev", "postgres", isolatedDSHVerifierURL, ""},
		{"foreign database", "0.0.0.0:8080", "true", "true", "dsh_test_dev", "bthwani_refoundation", "postgres", isolatedDSHVerifierURL, ""},
		{"foreign DB host", "0.0.0.0:8080", "true", "true", "dsh_test_dev", "bthwani_dsh_dev", "outside.invalid", isolatedDSHVerifierURL, ""},
		{"plaintext verifier", "0.0.0.0:8080", "true", "true", "dsh_test_dev", "bthwani_dsh_dev", "postgres", "http://identity:3302", ""},
		{"invalid mode", "127.0.0.1:8080", "TRUE", "", "dsh", "", "", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := map[string]string{
				"DSH_LISTEN_ADDR":                 tc.address,
				"BTHWANI_ISOLATED_CONTAINER_MODE": tc.container,
				"BTHWANI_ISOLATED_TEST_MODE":      tc.isolated,
				"REF_POSTGRES_DB":                 tc.database,
				"DSH_DB_HOST":                     tc.dbHost,
				"DSH_IDENTITY_VERIFIER_URL":       tc.verifier,
			}
			addr, err := admitDSHServingAddress(tc.schema, func(key string) string { return env[key] })
			if addr != tc.want || (err != nil) != (tc.want == "") {
				t.Fatalf("address=%q error=%v want=%q", addr, err, tc.want)
			}
		})
	}
}

func TestPublicDSHServerBoundsIncompleteBody(t *testing.T) {
	results := make(chan error, 2)
	srv := publicDSHServer("127.0.0.1:0", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := io.ReadAll(r.Body)
		results <- err
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	listener, err := net.Listen("tcp", srv.Addr)
	if err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- srv.Serve(listener) }()
	t.Cleanup(func() {
		srv.Close()
		if err := <-exited; !errors.Is(err, http.ErrServerClosed) {
			t.Errorf("serve: %v", err)
		}
	})
	conn, err := net.Dial("tcp", listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err = io.WriteString(conn, "POST /probe HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{"); err != nil {
		t.Fatal(err)
	}
	if srv.ReadHeaderTimeout != 5*time.Second || srv.ReadTimeout != 10*time.Second || srv.WriteTimeout != 20*time.Second || srv.IdleTimeout != 30*time.Second {
		t.Error("native public listener must bound header, complete read, response and idle")
	}
	wait := srv.ReadTimeout + 3*time.Second
	if srv.ReadTimeout == 0 {
		wait = 500 * time.Millisecond
	}
	select {
	case err = <-results:
		var timeout net.Error
		if !errors.As(err, &timeout) || !timeout.Timeout() {
			t.Fatalf("incomplete body did not time out: %v", err)
		}
	case <-time.After(wait):
		t.Fatal("incomplete body retained handler beyond admission deadline")
	}
	client := &http.Client{Timeout: 2 * time.Second}
	res, err := client.Post("http://"+listener.Addr().String()+"/probe", "application/json", strings.NewReader("{}"))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusNoContent || <-results != nil {
		t.Fatal("complete successor failed")
	}
}
