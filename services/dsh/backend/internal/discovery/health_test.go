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
	"testing"
	"time"
)

func TestDiscoveryHealthFailsClosedWithoutOwner(t *testing.T) {
	server := &Server{}
	for _, tc := range []struct {
		method string
		status int
		body   string
	}{
		{http.MethodGet, http.StatusServiceUnavailable, "{\"error\":\"OWNER_UNAVAILABLE\"}\n"},
		{http.MethodPost, http.StatusMethodNotAllowed, "{\"error\":\"METHOD_NOT_ALLOWED\"}\n"},
		{http.MethodHead, http.StatusMethodNotAllowed, "{\"error\":\"METHOD_NOT_ALLOWED\"}\n"},
	} {
		t.Run(tc.method, func(t *testing.T) {
			w := httptest.NewRecorder()
			server.ServeHTTP(w, httptest.NewRequest(tc.method, "/health", nil))
			if w.Code != tc.status || w.Body.String() != tc.body || w.Header().Get("Cache-Control") != "no-store" ||
				w.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("unexpected health response: %d %s %v", w.Code, w.Body, w.Header())
			}
		})
	}
}

func TestOwnerBackedDiscoveryHealthRequiresInitializedSchema(t *testing.T) {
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
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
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
	owner, err := New(db, "dsh_test_health_"+hex.EncodeToString(nonce[:]))
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(&Server{Owner: owner})
	defer server.Close()
	read := func(path string, expected int) map[string]any {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		resp, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != expected || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("%s returned %d, expected %d", path, resp.StatusCode, expected)
		}
		var body map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		return body
	}
	if body := read("/health", http.StatusServiceUnavailable); len(body) != 1 || body["error"] != "OWNER_UNAVAILABLE" {
		t.Fatalf("uninitialized owner admitted: %v", body)
	}
	if err := owner.BootstrapFresh(ctx, filepath.Join("..", "..", "..", "database", "schema")); err != nil {
		t.Fatal(err)
	}
	if body := read("/health", http.StatusOK); len(body) != 2 || body["service"] != "dsh" || body["status"] != "ok" {
		t.Fatalf("unexpected initialized owner health: %v", body)
	}
	if err := owner.BootstrapFresh(ctx, filepath.Join("..", "..", "..", "database", "schema")); err == nil {
		t.Fatal("existing schema admitted for reapplication")
	}
	body := read("/v1/public/stores?city_id=sanaa", http.StatusOK)
	items, ok := body["items"].([]any)
	if !ok || len(items) != 0 || body["revision"] != float64(0) {
		t.Fatalf("fresh empty owner projection changed: %v", body)
	}
	if body := read("/health", http.StatusOK); body["status"] != "ok" {
		t.Fatalf("health after refused reapplication: %v", body)
	}
}
