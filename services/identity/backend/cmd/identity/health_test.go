package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestIsolatedHealthReadiness(t *testing.T) {
	for _, tc := range []struct {
		name, method, target, body string
		chunked, absent            bool
		pingErr                    error
		status, calls              int
		response, allow            string
	}{
		{name: "ready", method: http.MethodGet, target: "/health", status: http.StatusOK, calls: 1, response: `{"status":"ok"}`},
		{name: "database failure", method: http.MethodGet, target: "/health", pingErr: errors.New("private database connection details"), status: http.StatusServiceUnavailable, calls: 1, response: `{"status":"unavailable"}`},
		{name: "missing database", method: http.MethodGet, target: "/health", absent: true, status: http.StatusServiceUnavailable, response: `{"status":"unavailable"}`},
		{name: "POST", method: http.MethodPost, target: "/health", status: http.StatusMethodNotAllowed, allow: "GET"},
		{name: "HEAD", method: http.MethodHead, target: "/health", status: http.StatusMethodNotAllowed, allow: "GET"},
		{name: "query", method: http.MethodGet, target: "/health?debug=true", status: http.StatusBadRequest},
		{name: "empty query", method: http.MethodGet, target: "/health?", status: http.StatusBadRequest},
		{name: "body", method: http.MethodGet, target: "/health", body: "payload", status: http.StatusBadRequest},
		{name: "chunked body", method: http.MethodGet, target: "/health", body: "payload", chunked: true, status: http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			var db readinessProbe
			if !tc.absent {
				db = readinessProbe(func(context.Context) error {
					calls++
					return tc.pingErr
				})
			}
			request := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
			if tc.chunked {
				request.ContentLength = -1
				request.TransferEncoding = []string{"chunked"}
			}
			recorder := httptest.NewRecorder()
			isolatedHealthHandler(db).ServeHTTP(recorder, request)
			if recorder.Code != tc.status || recorder.Body.String() != tc.response || calls != tc.calls {
				t.Fatalf("status=%d body=%q pings=%d; want %d %q %d", recorder.Code, recorder.Body.String(), calls, tc.status, tc.response, tc.calls)
			}
			for name, want := range map[string]string{
				"Cache-Control": "no-store", "Content-Type": "application/json",
				"X-Content-Type-Options": "nosniff", "Allow": tc.allow,
			} {
				if got := recorder.Header().Get(name); got != want {
					t.Errorf("%s=%q; want %q", name, got, want)
				}
			}
		})
	}
}

func TestIsolatedHealthBoundsDatabaseContext(t *testing.T) {
	var observed context.Context
	db := readinessProbe(func(ctx context.Context) error {
		observed = ctx
		deadline, ok := ctx.Deadline()
		if !ok || time.Until(deadline) <= 0 || time.Until(deadline) > 2*time.Second {
			t.Fatal("database readiness requires a bounded deadline")
		}
		return nil
	})
	response := httptest.NewRecorder()
	isolatedHealthHandler(db).ServeHTTP(response, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/health", nil))
	if response.Code != http.StatusOK || observed == nil || !errors.Is(observed.Err(), context.Canceled) {
		t.Fatal("successful probe did not release its bounded context")
	}

	parent, cancel := context.WithCancel(t.Context())
	cancel()
	calls := 0
	response = httptest.NewRecorder()
	isolatedHealthHandler(readinessProbe(func(ctx context.Context) error {
		calls++
		if !errors.Is(ctx.Err(), context.Canceled) {
			t.Fatal("request cancellation did not reach the database probe")
		}
		return ctx.Err()
	})).ServeHTTP(response, httptest.NewRequestWithContext(parent, http.MethodGet, "/health", nil))
	if calls != 0 || response.Code != http.StatusServiceUnavailable || response.Body.String() != `{"status":"unavailable"}` {
		t.Fatal("cancelled request reported readiness")
	}
}

func TestCancelledHealthCannotReportReady(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	response := httptest.NewRecorder()
	isolatedHealthHandler(readinessProbe(func(context.Context) error { return nil })).ServeHTTP(
		response, httptest.NewRequestWithContext(ctx, http.MethodGet, "/health", nil))
	if response.Code != http.StatusServiceUnavailable {
		t.Fatalf("cancelled readiness reported %d", response.Code)
	}
}

func TestCancelledHealthDuringProbeCannotReportReady(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	response := httptest.NewRecorder()
	isolatedHealthHandler(func(context.Context) error {
		cancel()
		return nil
	}).ServeHTTP(response, httptest.NewRequestWithContext(ctx, http.MethodGet, "/health", nil))
	if response.Code != http.StatusServiceUnavailable || response.Body.String() != "{\"status\":\"unavailable\"}" {
		t.Fatal("cancelled probe reported readiness")
	}
}
