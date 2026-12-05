package main

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/discovery"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeavailability"
)

func TestEmployeeDirectoryExplicitIsolatedTransport(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	t.Setenv("DSH_ENABLE_ISOLATED_EMPLOYEES", "false")
	h, err := isolatedEmployeeHandler(t.Context(), nil, "dsh", "0.0.0.0:8080", next, nil)
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/stores/store-a/employees", nil))
	if w.Code != http.StatusTeapot {
		t.Fatalf("disabled route changed fallback: %d", w.Code)
	}
	if err := verifyConfiguredEmployeeStorage(t.Context(), nil, "dsh"); err != nil {
		t.Fatalf("disabled directory introduced a preflight dependency: %v", err)
	}

	t.Setenv("DSH_ENABLE_ISOLATED_EMPLOYEES", "true")
	for _, tc := range []struct {
		name, testMode, containerMode, schema, listen, verifier, dbHost, database string
		allowed                                                                   bool
	}{
		{"verified container", "true", "true", "dsh_test_employees", "0.0.0.0:8080", isolatedDSHVerifierURL, "postgres", storeavailability.DevelopmentDatabase, true},
		{"verified loopback", "true", "", "dsh_test_employees", "127.0.0.1:8080", "http://127.0.0.1:3302", "", "", true},
		{"IPv6 loopback", "true", "", "dsh_test_employees", "[::1]:8080", "http://127.0.0.1:3302", "", "", true},
		{"missing isolation", "", "true", "dsh_test_employees", "0.0.0.0:8080", isolatedDSHVerifierURL, "postgres", storeavailability.DevelopmentDatabase, false},
		{"missing container mode", "true", "", "dsh_test_employees", "0.0.0.0:8080", isolatedDSHVerifierURL, "postgres", storeavailability.DevelopmentDatabase, false},
		{"protected schema", "true", "true", "dsh", "0.0.0.0:8080", isolatedDSHVerifierURL, "postgres", storeavailability.DevelopmentDatabase, false},
		{"empty isolated schema suffix", "true", "true", "dsh_test_", "0.0.0.0:8080", isolatedDSHVerifierURL, "postgres", storeavailability.DevelopmentDatabase, false},
		{"wrong port", "true", "true", "dsh_test_employees", "0.0.0.0:8081", isolatedDSHVerifierURL, "postgres", storeavailability.DevelopmentDatabase, false},
		{"wrong verifier", "true", "true", "dsh_test_employees", "0.0.0.0:8080", "https://outside.example", "postgres", storeavailability.DevelopmentDatabase, false},
		{"wrong database host", "true", "true", "dsh_test_employees", "0.0.0.0:8080", isolatedDSHVerifierURL, "outside.example", storeavailability.DevelopmentDatabase, false},
		{"protected database", "true", "true", "dsh_test_employees", "0.0.0.0:8080", isolatedDSHVerifierURL, "postgres", "production", false},
		{"wildcard shorthand", "true", "true", "dsh_test_employees", ":8080", isolatedDSHVerifierURL, "postgres", storeavailability.DevelopmentDatabase, false},
		{"protected loopback schema", "true", "", "dsh", "127.0.0.1:8080", "http://127.0.0.1:3302", "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("BTHWANI_ISOLATED_TEST_MODE", tc.testMode)
			t.Setenv("BTHWANI_ISOLATED_CONTAINER_MODE", tc.containerMode)
			t.Setenv("DSH_IDENTITY_VERIFIER_URL", tc.verifier)
			t.Setenv("DSH_DB_HOST", tc.dbHost)
			t.Setenv("REF_POSTGRES_DB", tc.database)
			// No live database is supplied. An admitted transport must still fail
			// independently at the owner's mandatory database/Identity readiness guard.
			_, err := isolatedEmployeeHandler(t.Context(), nil, tc.schema, tc.listen, next, nil)
			const ownerGuard = "employee directory requires an isolated DSH schema and Identity"
			if err == nil {
				t.Fatal("nil database was admitted")
			}
			if (err.Error() == ownerGuard) != tc.allowed {
				t.Fatalf("unexpected transport admission (allowed=%t): %v", tc.allowed, err)
			}
		})
	}
}

func TestEmployeeDirectoryMountPostgres(t *testing.T) {
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || os.Getenv("DSH_EMPLOYEES_TEST") != "true" {
		t.Skip("requires explicitly isolated DSH PostgreSQL")
	}
	if os.Getenv("DSH_DB_HOST") != "127.0.0.1" || os.Getenv("REF_POSTGRES_DB") != "bthwani_dsh_regression_test" ||
		os.Getenv("REF_POSTGRES_USER") != "bthwani_dsh_regression_owner" || !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(os.Getenv("REF_POSTGRES_PASSWORD")) {
		t.Fatal("requires isolated loopback DSH database")
	}
	db, err := discovery.OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var admitted bool
	if err := db.QueryRowContext(t.Context(), `SELECT current_database()='bthwani_dsh_regression_test'
		AND current_user='bthwani_dsh_regression_owner' AND session_user=current_user
		AND pg_catalog.inet_server_addr()='127.0.0.1'::inet
		AND d.datdba=r.oid AND r.rolcanlogin
		AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
		AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
		FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON d.datname=current_database()
		WHERE r.rolname=current_user`).Scan(&admitted); err != nil || !admitted {
		t.Fatal("requires the disposable non-elevated CI database owner")
	}
	suffix := make([]byte, 5)
	if _, err := rand.Read(suffix); err != nil {
		t.Fatal(err)
	}
	schema := "dsh_test_hr_mount_" + hex.EncodeToString(suffix)
	owner, err := discovery.New(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	fallback := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	t.Setenv("DSH_ENABLE_ISOLATED_EMPLOYEES", "true")
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", "http://127.0.0.1:3302")
	if _, err := isolatedEmployeeHandler(t.Context(), db, schema, "127.0.0.1:8080", fallback, nil); err == nil || err.Error() != "isolated employee directory migration unavailable" {
		t.Fatalf("missing owner baseline accepted: %v", err)
	}
	if err := owner.BootstrapFresh(t.Context(), filepath.Join("..", "..", "..", "database", "schema")); err != nil {
		t.Fatal(err)
	}
	// A catalog entry for the table and its version column is not enough to
	// prove the directory can serve reads and profile changes.
	if _, err := db.ExecContext(t.Context(), "ALTER TABLE "+schema+".employees RENAME COLUMN job_title TO unavailable_job_title"); err != nil {
		t.Fatal(err)
	}
	if _, err := isolatedEmployeeHandler(t.Context(), db, schema, "127.0.0.1:8080", fallback, nil); err == nil {
		t.Error("employee directory admitted a baseline missing the job title column")
	}
	if err := verifyConfiguredEmployeeStorage(t.Context(), db, schema); err == nil {
		t.Error("preflight admitted the same incomplete employee baseline")
	}
	if _, err := db.ExecContext(t.Context(), "ALTER TABLE "+schema+".employees RENAME COLUMN unavailable_job_title TO job_title"); err != nil {
		t.Fatal(err)
	}
	if err := verifyConfiguredEmployeeStorage(t.Context(), db, schema); err != nil {
		t.Fatalf("preflight denied the complete employee baseline: %v", err)
	}
	// A valid loopback listener does not permit an invalid Identity origin.
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", "http://outside.invalid")
	if _, err := isolatedEmployeeHandler(t.Context(), db, schema, "127.0.0.1:8080", fallback, nil); !errors.Is(err, identityaccess.ErrInvalidOrigin) {
		t.Fatalf("invalid Identity origin accepted: %v", err)
	}
	t.Setenv("DSH_IDENTITY_VERIFIER_URL", "http://127.0.0.1:3302")
	const browser = "http://localhost:8082"
	h, err := isolatedEmployeeHandler(t.Context(), db, schema, "127.0.0.1:8080", fallback, map[string]bool{browser: true})
	if err != nil {
		t.Fatal(err)
	}
	const id = "00000000-0000-4000-8000-000000000001"
	for _, root := range []string{"/v1/operators/employees", "/v1/stores/store-a/employees"} {
		for _, route := range []struct{ method, path string }{
			{"GET", root}, {"POST", root}, {"GET", root + "/" + id}, {"PATCH", root + "/" + id},
			{"GET", root + "/" + id + "/registration-audit"}, {"GET", root + "/" + id + "/profile-changes"},
		} {
			for _, origin := range []string{browser, "http://foreign.invalid"} {
				req := httptest.NewRequest(http.MethodOptions, route.path, nil)
				req.Header.Set("Origin", origin)
				req.Header.Set("Access-Control-Request-Method", route.method)
				req.Header.Set("Access-Control-Request-Headers", "authorization, content-type")
				w := httptest.NewRecorder()
				h.ServeHTTP(w, req)
				if origin == browser {
					if w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != browser ||
						w.Header().Get("Access-Control-Allow-Methods") != route.method ||
						w.Header().Get("Access-Control-Allow-Credentials") != "" {
						t.Fatalf("employee preflight %s %s: %d %v", route.method, route.path, w.Code, w.Header())
					}
				} else if w.Code != 403 || w.Header().Get("Access-Control-Allow-Origin") != "" {
					t.Fatalf("foreign employee preflight: %d %v", w.Code, w.Header())
				}
			}
		}
	}
	for _, path := range []string{"/v1/operators/employees", "/v1/operators/employees/" + id, "/v1/operators/employees/" + id + "/registration-audit", "/v1/stores/store-a/employees", "/v1/stores/store-a/employees/" + id, "/v1/stores/store-a/employees/" + id + "/registration-audit"} {
		t.Run(path, func(t *testing.T) {
			w := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.Header.Set("Origin", browser)
			h.ServeHTTP(w, req)
			if w.Header().Get("Access-Control-Allow-Origin") != browser || w.Header().Get("Access-Control-Allow-Credentials") != "" {
				t.Fatal("employee owner lost browser rejection envelope")
			}
			if w.Code != http.StatusUnauthorized || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("unprotected route: %d %v", w.Code, w.Header())
			}
		})
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/public/unrelated", nil))
	if w.Code != http.StatusTeapot {
		t.Fatalf("fallback changed: %d", w.Code)
	}
	var employees, audits int
	if err := db.QueryRowContext(t.Context(), "SELECT (SELECT count(*) FROM "+schema+".employees), (SELECT count(*) FROM "+schema+".employee_registration_audit)").Scan(&employees, &audits); err != nil {
		t.Fatal(err)
	}
	if employees != 0 || audits != 0 {
		t.Fatal("anonymous requests wrote owner data")
	}
}
