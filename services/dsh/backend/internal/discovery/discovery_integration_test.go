package discovery

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newDiscoveryTestOwner(t *testing.T) *Owner {
	t.Helper()
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" {
		t.Skip("requires explicitly isolated owner PostgreSQL")
	}
	if os.Getenv("REF_POSTGRES_DB") != "bthwani_refoundation" ||
		os.Getenv("REF_POSTGRES_USER") != "bthwani_ci" ||
		os.Getenv("DSH_DB_HOST") != "127.0.0.1" ||
		os.Getenv("DSH_BOOTSTRAP_SYNTHETIC_REGISTRATION") == "true" {
		t.Fatal("refusing noncanonical disposable health fixture")
	}
	db, err := OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	var isolated bool
	if err := db.QueryRowContext(ctx, `SELECT current_database()='bthwani_refoundation'
		AND current_user='bthwani_ci'
		AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member=pg_roles.oid)
		FROM pg_catalog.pg_roles WHERE rolname=current_user`).Scan(&isolated); err != nil || !isolated {
		t.Fatalf("disposable fixture principal not proven: %v", err)
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		t.Fatal(err)
	}
	owner, err := New(db, "dsh_test_discovery_"+hex.EncodeToString(nonce[:]))
	if err != nil {
		t.Fatal(err)
	}
	return owner
}

func discoveryBaselineDirectory() string {
	return filepath.Join("..", "..", "..", "database", "schema")
}

func newDiscoveryTestServer(t *testing.T, owner *Owner) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(&Server{Owner: owner, AllowedOrigins: map[string]bool{"http://localhost:18101": true}})
	t.Cleanup(server.Close)
	return server
}

func seededDiscoveryFixture(t *testing.T) (*Owner, *httptest.Server) {
	t.Helper()
	owner := newDiscoveryTestOwner(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	if err := owner.BootstrapFresh(ctx, discoveryBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	if err := owner.ImportSynthetic(ctx); err != nil {
		t.Fatal(err)
	}
	return owner, newDiscoveryTestServer(t, owner)
}

func readDiscoveryJSON(t *testing.T, server *httptest.Server, path string, status int, target any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != status || resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("%s: status=%d expected=%d cache=%q", path, resp.StatusCode, status, resp.Header.Get("Cache-Control"))
	}
	if err := json.NewDecoder(resp.Body).Decode(target); err != nil {
		t.Fatal(err)
	}
}

func TestOwnerBackedMarketplaceVisibility(t *testing.T) {
	_, server := seededDiscoveryFixture(t)
	var raw json.RawMessage
	readDiscoveryJSON(t, server, "/v1/public/stores?city_id=sanaa", 200, &raw)
	var listed page[publicStore]
	if err := json.Unmarshal(raw, &listed); err != nil {
		t.Fatal(err)
	}
	if len(listed.Items) != 2 || listed.Items[0].ID != "market-sanaa" || listed.Items[1].ID != "market-sanaa-paused" {
		t.Fatalf("unexpected public marketplace: %s", raw)
	}
	for _, item := range listed.Items {
		if item.OrderingAvailable {
			t.Fatal("unsupported checkout shown as available")
		}
	}
	for _, private := range []string{"owner-a", "owner-b", "direct-sanaa", "draft-sanaa", "market-aden", "disabled-vertical-store"} {
		if strings.Contains(string(raw), private) {
			t.Fatalf("public data leak: %s", raw)
		}
	}
	var empty page[publicStore]
	readDiscoveryJSON(t, server, "/v1/public/stores?city_id=unknown", 200, &empty)
	if len(empty.Items) != 0 {
		t.Fatal("unknown city not empty")
	}
	var detail publicStore
	readDiscoveryJSON(t, server, "/v1/public/stores/direct-sanaa", 200, &detail)
	if detail.ID != "direct-sanaa" {
		t.Fatal("published Direct link not accessible")
	}
	for _, id := range []string{"draft-sanaa", "disabled-vertical-store"} {
		var failure map[string]string
		readDiscoveryJSON(t, server, "/v1/public/stores/"+id, 404, &failure)
		if len(failure) != 1 || failure["error"] != "NOT_FOUND" {
			t.Fatalf("private store disclosed: %v", failure)
		}
	}
	readDiscoveryJSON(t, server, "/v1/public/stores/market-sanaa-paused", 200, &detail)
	if detail.OrderabilityStatus != "OPERATIONALLY_UNAVAILABLE" || detail.OrderingAvailable {
		t.Fatalf("unexpected orderability: %+v", detail)
	}
}
