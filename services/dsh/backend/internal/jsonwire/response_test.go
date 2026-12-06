package jsonwire

import (
	"errors"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
)

type failedResponseValue struct{}

func (failedResponseValue) MarshalJSON() ([]byte, error) {
	return []byte(`{"private":"must not escape"}`), errors.New("private encoding detail")
}

func TestWriteJSONPreservesWireAndRejectsEncodingFailure(t *testing.T) {
	for _, profile := range []struct {
		name                    string
		profiles                []ResponseProfile
		media, fallback, ending string
	}{
		{"default store", nil, "application/json; charset=utf-8", `{"code":"STORE_OWNER_UNAVAILABLE"}`, "\n"},
		{"explicit store", []ResponseProfile{StoreResponse}, "application/json; charset=utf-8", `{"code":"STORE_OWNER_UNAVAILABLE"}`, "\n"},
		{"error envelope", []ResponseProfile{ErrorResponse}, "application/json; charset=utf-8", `{"error":"OWNER_UNAVAILABLE"}`, "\n"},
		{"plain error", []ResponseProfile{PlainErrorResponse}, "application/json", `{"error":"OWNER_UNAVAILABLE"}`, "\n"},
		{"employee", []ResponseProfile{EmployeeResponse}, "application/json", `{"code":"EMPLOYEE_OWNER_UNAVAILABLE"}`, ""},
	} {
		t.Run(profile.name, func(t *testing.T) {
			for _, tc := range []struct {
				name         string
				status, want int
				value        any
				body         string
			}{
				{"success", 200, 200, map[string]string{"id": "a"}, `{"id":"a"}`},
				{"created", 201, 201, map[string]string{"id": "a"}, `{"id":"a"}`},
				{"unauthorized", 401, 401, map[string]string{"id": "a"}, `{"id":"a"}`},
				{"channel", 200, 503, make(chan int), profile.fallback},
				{"nonfinite", 200, 503, math.Inf(1), profile.fallback},
				{"marshal error", 201, 503, failedResponseValue{}, profile.fallback},
				{"denial serialization error", 401, 503, make(chan int), profile.fallback},
			} {
				t.Run(tc.name, func(t *testing.T) {
					w := httptest.NewRecorder()
					if tc.status == 401 {
						w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
					}
					WriteJSON(w, tc.status, tc.value, profile.profiles...)
					r := w.Result()
					challenge := ""
					if tc.want == 401 {
						challenge = `Bearer realm="dsh"`
					}
					if r.StatusCode != tc.want || w.Body.String() != tc.body+profile.ending ||
						r.Header.Get("Content-Type") != profile.media ||
						r.Header.Get("Cache-Control") != "no-store" ||
						r.Header.Get("X-Content-Type-Options") != "nosniff" ||
						r.Header.Get("WWW-Authenticate") != challenge {
						t.Fatalf("status=%d headers=%v body=%q", r.StatusCode, r.Header, w.Body.String())
					}
				})
			}
		})
	}
}

func TestWriteJSONInvalidProfileFailsClosed(t *testing.T) {
	for _, profiles := range [][]ResponseProfile{{ResponseProfile(255)}, {StoreResponse, ErrorResponse}} {
		w := httptest.NewRecorder()
		WriteJSON(w, http.StatusOK, map[string]string{"private": "no"}, profiles...)
		if w.Code != 503 || w.Body.String() != "{\"code\":\"STORE_OWNER_UNAVAILABLE\"}\n" {
			t.Fatalf("invalid profile admitted: %d %q", w.Code, w.Body.String())
		}
	}
}
