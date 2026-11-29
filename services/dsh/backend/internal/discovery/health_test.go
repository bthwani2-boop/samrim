package discovery

import (
	"context"
	"net/http"
	"net/http/httptest"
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
	owner := newDiscoveryTestOwner(t)
	server := newDiscoveryTestServer(t, owner)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	read := func(path string, status int) map[string]any {
		t.Helper()
		var body map[string]any
		readDiscoveryJSON(t, server, path, status, &body)
		return body
	}
	if body := read("/health", http.StatusServiceUnavailable); len(body) != 1 || body["error"] != "OWNER_UNAVAILABLE" {
		t.Fatalf("uninitialized owner admitted: %v", body)
	}
	if err := owner.BootstrapFresh(ctx, discoveryBaselineDirectory()); err != nil {
		t.Fatal(err)
	}
	if body := read("/health", http.StatusOK); len(body) != 2 || body["service"] != "dsh" || body["status"] != "ok" {
		t.Fatalf("unexpected initialized owner health: %v", body)
	}
	if err := owner.BootstrapFresh(ctx, discoveryBaselineDirectory()); err == nil {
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
