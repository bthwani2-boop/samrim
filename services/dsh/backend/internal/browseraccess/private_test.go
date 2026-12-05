package browseraccess

import (
	"encoding/base64"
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
	// The canonical Identity wire parser, not a second local token rule,
	// owns the distinction between native credentials and browser grants.
	nativeToken := "Bearer " + base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	grant := "Bearer " + base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	for _, source := range []string{origin, "http://customer.bthwani.localhost:8081"} {
		origins[source] = true
		for _, tokens := range [][]string{{nativeToken}, {""}, {"Bearer malformed"}, {grant, grant}, {grant, nativeToken}} {
			r := httptest.NewRequest(http.MethodPut, target, nil)
			r.Header.Set("Origin", source)
			for _, token := range tokens {
				r.Header.Add("Authorization", token)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, r)
			if rec.Code != 403 || calls != 0 || rec.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatalf("invalid browser credential reached owner: %d %d", rec.Code, calls)
			}
		}
	}
	actual := httptest.NewRequest(http.MethodPut, target, nil)
	actual.Header.Set("Origin", origin)
	actual.Header.Set("Sec-Fetch-Site", "cross-site")
	actual.Header.Set("Authorization", grant)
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
	anonymous := httptest.NewRequest(http.MethodPut, target, nil)
	anonymous.Header.Set("Origin", origin)
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, anonymous)
	if w.Code != 401 || calls != 2 {
		t.Fatal("anonymous policy must remain with the owner")
	}
	native := httptest.NewRequest(http.MethodPut, target, nil)
	native.Header.Set("Authorization", nativeToken)
	w = httptest.NewRecorder()
	// A separate handler checks originless transport without assuming that
	// a credential's shape itself proves the actor.
	nativeMux := http.NewServeMux()
	nativeMux.HandleFunc("PUT "+target, func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != nativeToken || !NativeOrAdmitted(r) {
			t.Error("native transport changed")
		}
		w.WriteHeader(200)
	})
	Private(nativeMux, origins).ServeHTTP(w, native)
	if w.Code != 200 || w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("native owner contract changed")
	}
	if !NativeOrAdmitted(native) {
		t.Fatal("native transport refused")
	}
	native.Header.Set("Sec-Fetch-Site", "cross-site")
	if NativeOrAdmitted(native) {
		t.Fatal("unadmitted cross-site transport accepted")
	}
}
