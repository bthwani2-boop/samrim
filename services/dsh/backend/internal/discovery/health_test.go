package discovery

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestDiscoveryReadRejectsRepresentationMetadata(t *testing.T) {
	for _, path := range []string{"/health", "/v1/public/cities", "/v1/public/verticals", "/v1/public/stores", "/v1/public/offers", "/v1/public/stores/store-a", "/v1/public/stores/store-a/offers", "/v1/public/stores/store-a/offers/offer-a", "/v1/public/stores/store-a/offers/offer-a/estimate"} {
		for name, alter := range testfixture.InvalidEmptyRepresentations() {
			t.Run(path+"/"+name, func(t *testing.T) {
				r := httptest.NewRequest(http.MethodGet, path, nil)
				alter(r)
				w := httptest.NewRecorder()
				(&Server{}).ServeHTTP(w, r)
				if w.Code != http.StatusBadRequest || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("representation metadata admitted: %d %s", w.Code, w.Body)
				}
			})
		}
	}
}

func TestDiscoveryHealthFailsClosedWithoutOwner(t *testing.T) {
	// Unsupported read envelopes must be rejected before any owner query.
	// Preserve the existing canonical readiness request and method behavior.
	for _, tc := range []struct {
		name, path string
		body       bool
		chunked    bool
	}{
		{name: "query", path: "/health?probe=1"},
		{name: "empty query", path: "/health?"},
		{name: "malformed query", path: "/health?probe=%ZZ"},
		{name: "body", path: "/health", body: true},
		{name: "chunked framing", path: "/health", chunked: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, tc.path, nil)
			if tc.body {
				r = httptest.NewRequest(http.MethodGet, tc.path, strings.NewReader("{}"))
			}
			if tc.chunked {
				r.TransferEncoding = []string{"chunked"}
				r.ContentLength = -1
			}
			w := httptest.NewRecorder()
			(&Server{}).ServeHTTP(w, r)
			if w.Code != http.StatusBadRequest || w.Body.String() != "{\"error\":\"INVALID_REQUEST\"}\n" ||
				w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("invalid readiness request reached owner: %d %s", w.Code, w.Body)
			}
		})
	}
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
			if tc.status == http.StatusMethodNotAllowed && w.Header().Get("Allow") != http.MethodGet {
				t.Fatalf("missing readiness method advertisement: %v", w.Header())
			}
		})
	}
}

// The native CI boundary stage creates this dedicated empty owner database.
// Install the same serving ACL used by the actual isolated owner. Never run
// privilege-drift cases against retained development or production data.
func TestOwnerBackedDedicatedRuntimeHealth(t *testing.T) {
	testfixture.RequireRegressionBoundaryFixture(t)
	const schema = "dsh_test_seed_boundary"
	t.Setenv("REF_POSTGRES_DB", ownerschema.DevelopmentDatabase)
	t.Setenv("REF_POSTGRES_USER", "bthwani_dsh_owner")
	ownerDB, err := ownerschema.OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	defer ownerDB.Close()
	testfixture.ProveBoundaryFixturePrincipal(t, ownerDB, ownerschema.DevelopmentDatabase, "bthwani_dsh_owner")
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	acl, err := os.ReadFile(filepath.Join(filepath.Dir(testfixture.DSHBaselineDirectory()), "access", "00_runtime.sql"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ownerDB.ExecContext(ctx, strings.ReplaceAll(string(acl), "__SCHEMA__", schema)); err != nil {
		t.Fatal("canonical serving ACL:", err)
	}
	owner, err := New(ownerDB, schema)
	if err != nil {
		t.Fatal(err)
	}

	t.Setenv("REF_POSTGRES_USER", ownerschema.DevelopmentRuntimeRole)
	runtimeDB, err := ownerschema.OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	defer runtimeDB.Close()
	runtimeOwner, err := New(runtimeDB, schema)
	if err != nil {
		t.Fatal(err)
	}
	server := &Server{Owner: runtimeOwner, StoreAvailabilityEnabled: true}
	assertHealth := func(t *testing.T, handler http.Handler, want int) {
		t.Helper()
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/health", nil))
		if w.Code != want {
			t.Fatalf("dedicated health=%d want=%d: %s", w.Code, want, w.Body.String())
		}
		if want == http.StatusServiceUnavailable && w.Body.String() != "{\"error\":\"OWNER_UNAVAILABLE\"}\n" {
			t.Fatalf("invalid refusal envelope: %s", w.Body.String())
		}
	}
	assertHealth(t, server, http.StatusOK)
	assertHealth(t, &Server{Owner: owner}, http.StatusServiceUnavailable)
	t.Run("privilege-drift", func(t *testing.T) {
		if _, err := ownerDB.ExecContext(ctx, "GRANT TEMP ON DATABASE bthwani_dsh_dev TO bthwani_dsh_runtime"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			restore, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if _, err := ownerDB.ExecContext(restore, "REVOKE TEMP ON DATABASE bthwani_dsh_dev FROM bthwani_dsh_runtime"); err != nil {
				t.Fatal(err)
			}
		})
		assertHealth(t, server, http.StatusServiceUnavailable)
	})
	assertHealth(t, server, http.StatusOK)
}

func TestOwnerBackedDiscoveryHealthRequiresInitializedSchema(t *testing.T) {
	owner := newDiscoveryTestOwner(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	public := newDiscoveryTestServer(t, owner)
	scheduled := httptest.NewServer(&Server{Owner: owner, StoreAvailabilityEnabled: true})
	t.Cleanup(scheduled.Close)

	assertHealth := func(t *testing.T, server *httptest.Server, status int) {
		t.Helper()
		var body map[string]any
		readDiscoveryJSON(t, server, "/health", status, &body)
		if status == http.StatusOK {
			if len(body) != 2 || body["service"] != "dsh" || body["status"] != "ok" {
				t.Fatalf("unexpected ready response: %v", body)
			}
		} else if len(body) != 1 || body["error"] != "OWNER_UNAVAILABLE" {
			t.Fatalf("unexpected unavailable response: %v", body)
		}
	}
	assertHealth(t, public, http.StatusServiceUnavailable)
	assertHealth(t, scheduled, http.StatusServiceUnavailable)
	if err := ownerbootstrap.BootstrapFresh(ctx, owner.DB, owner.Schema, testfixture.DSHBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	assertHealth(t, public, http.StatusOK)
	assertHealth(t, scheduled, http.StatusOK)
	for _, server := range []*httptest.Server{public, scheduled} {
		var invalid map[string]any
		readDiscoveryJSON(t, server, "/health?probe=1", http.StatusBadRequest, &invalid)
		if len(invalid) != 1 || invalid["error"] != "INVALID_REQUEST" {
			t.Fatalf("invalid ready-owner request: %v", invalid)
		}
	}
	if err := ownerbootstrap.BootstrapFresh(ctx, owner.DB, owner.Schema, testfixture.DSHBaselineDirectory()); err == nil {
		t.Fatal("existing schema admitted for reapplication")
	}
	var body map[string]any
	readDiscoveryJSON(t, public, "/v1/public/stores?city_id=sanaa", http.StatusOK, &body)
	items, ok := body["items"].([]any)
	if !ok || len(items) != 0 || body["revision"] != float64(0) {
		t.Fatalf("fresh empty owner projection changed: %v", body)
	}
	for _, relation := range []string{"service_cities", "verticals", "stores", "customer_offer_states",
		"store_operational_availability", "store_operational_weekly_hours"} {
		t.Run("missing-"+relation, func(t *testing.T) {
			if _, err := owner.DB.ExecContext(ctx, "ALTER TABLE "+owner.Schema+"."+relation+" RENAME TO health_missing"); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				restore, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				if _, err := owner.DB.ExecContext(restore, "ALTER TABLE "+owner.Schema+".health_missing RENAME TO "+relation); err != nil {
					t.Fatal(err)
				}
			})
			assertHealth(t, scheduled, http.StatusServiceUnavailable)
			if relation == "store_operational_availability" || relation == "store_operational_weekly_hours" {
				assertHealth(t, public, http.StatusOK)
			} else {
				assertHealth(t, public, http.StatusServiceUnavailable)
			}
		})
		assertHealth(t, public, http.StatusOK)
		assertHealth(t, scheduled, http.StatusOK)
	}
	t.Run("missing-projection-column", func(t *testing.T) {
		if _, err := owner.DB.ExecContext(ctx, "ALTER VIEW "+owner.Schema+".customer_offer_states RENAME COLUMN price_yer TO health_missing_price"); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			restore, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if _, err := owner.DB.ExecContext(restore, "ALTER VIEW "+owner.Schema+".customer_offer_states RENAME COLUMN health_missing_price TO price_yer"); err != nil {
				t.Fatal(err)
			}
		})
		assertHealth(t, public, http.StatusServiceUnavailable)
		assertHealth(t, scheduled, http.StatusServiceUnavailable)
	})
	assertHealth(t, public, http.StatusOK)
	assertHealth(t, scheduled, http.StatusOK)
}
