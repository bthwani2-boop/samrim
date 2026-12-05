package browseraccess

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPrivateAdmissionIsBoundToActualOwnerRequest(t *testing.T) {
	const origin = "http://localhost:8081"
	const target = "/v1/carts/store-a"
	origins := map[string]bool{origin: true}
	calls := 0
	mux := http.NewServeMux()
	mux.HandleFunc("PUT /v1/carts/{storeID}", func(w http.ResponseWriter, r *http.Request) {
		calls++
		if !NativeOrAdmitted(r) || r.PathValue("storeID") != "store-a" {
			t.Error("owner request admission or native route binding missing")
		}
		other := r.Clone(r.Context())
		other.Method = http.MethodPatch
		if NativeOrAdmitted(other) {
			t.Error("admission inherited by another method")
		}
		other = r.Clone(r.Context())
		other.URL.Path = "/v1/carts/store-b"
		if NativeOrAdmitted(other) {
			t.Error("admission inherited by another target")
		}
		other = r.Clone(r.Context())
		other.Header.Set("Origin", "http://foreign.invalid")
		if NativeOrAdmitted(other) {
			t.Error("admission inherited by another origin")
		}
		w.WriteHeader(http.StatusUnauthorized)
	})
	handler := Private(mux, origins)

	preflight := httptest.NewRequest(http.MethodOptions, target, nil)
	preflight.Header.Set("Origin", origin)
	preflight.Header.Set("Access-Control-Request-Method", "PUT")
	preflight.Header.Set("Access-Control-Request-Headers", "authorization, content-type")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, preflight)
	if w.Code != 204 || calls != 0 || w.Header().Get("Access-Control-Allow-Methods") != "PUT" {
		t.Fatalf("preflight executed owner or lost method: %d %d", w.Code, calls)
	}
	for _, tc := range []struct {
		name, method, path, source string
		extra                      map[string]string
	}{
		{"foreign", "PUT", target, "http://foreign.invalid", nil},
		{"cookie", "PUT", target, origin, map[string]string{"Cookie": "synthetic=value"}},
		{"unknown", "PUT", "/v1/unknown", origin, nil},
		{"wrong method", "PATCH", target, origin, nil},
		{"unexpected preflight", "PUT", target, origin, map[string]string{"Access-Control-Request-Method": "PUT"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, nil)
			req.Header.Set("Origin", tc.source)
			for k, v := range tc.extra {
				req.Header.Set(k, v)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != 403 || calls != 0 || w.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatalf("unadmitted browser reached owner: %d %d", w.Code, calls)
			}
		})
	}
	actual := httptest.NewRequest(http.MethodPut, target, nil)
	actual.Header.Set("Origin", origin)
	actual.Header.Set("Sec-Fetch-Site", "cross-site")
	if NativeOrAdmitted(actual) {
		t.Fatal("origin alone manufactured admission")
	}
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, actual)
	if w.Code != 401 || calls != 1 || w.Header().Get("Access-Control-Allow-Origin") != origin ||
		w.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("admitted transport replaced owner authorization: %d %d", w.Code, calls)
	}
	if NativeOrAdmitted(actual) {
		t.Fatal("admission escaped request context")
	}
	native := httptest.NewRequest(http.MethodPut, target, nil)
	if !NativeOrAdmitted(native) {
		t.Fatal("native transport refused")
	}
	native.Header.Set("Sec-Fetch-Site", "cross-site")
	if NativeOrAdmitted(native) {
		t.Fatal("unadmitted cross-site transport accepted")
	}
}
