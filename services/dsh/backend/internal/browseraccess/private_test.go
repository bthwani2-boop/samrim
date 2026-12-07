package browseraccess

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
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

func TestPrivateNativeMetadataBeforeOwner(t *testing.T) {
	const target = "/v1/actors/me/notifications"
	for _, tc := range []struct {
		name    string
		headers http.Header
		want    bool
	}{
		{"native", nil, true},
		{"server fetch mode", http.Header{"Sec-Fetch-Mode": {"cors"}}, true},
		{"cookie", http.Header{"Cookie": {"synthetic=value"}}, false},
		{"cross site", http.Header{"Sec-Fetch-Site": {"cross-site"}}, false},
		{"same site", http.Header{"Sec-Fetch-Site": {"same-site"}}, false},
		{"same origin", http.Header{"Sec-Fetch-Site": {"same-origin"}}, false},
		{"duplicate site", http.Header{"Sec-Fetch-Site": {"same-site", "cross-site"}}, false},
		{"destination", http.Header{"Sec-Fetch-Dest": {"empty"}}, false},
		{"user navigation", http.Header{"Sec-Fetch-User": {"?1"}}, false},
		{"preflight method", http.Header{"Access-Control-Request-Method": {"GET"}}, false},
		{"preflight headers", http.Header{"Access-Control-Request-Headers": {"authorization"}}, false},
		{"private network", http.Header{"Access-Control-Request-Private-Network": {"true"}}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			h := Private(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				w.WriteHeader(http.StatusNoContent)
			}), nil)
			r := httptest.NewRequest(http.MethodGet, target, nil)
			for key, values := range tc.headers {
				for _, value := range values {
					r.Header.Add(key, value)
				}
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			wantCode, wantCalls := http.StatusForbidden, 0
			if tc.want {
				wantCode, wantCalls = http.StatusNoContent, 1
			}
			if NativeOrAdmitted(r) != tc.want || w.Code != wantCode || calls != wantCalls {
				t.Errorf("native admission=%v status=%d calls=%d", NativeOrAdmitted(r), w.Code, calls)
			}
		})
	}
}

func TestPrivateAdmissionCannotBecomeNativeByRemovingOrigin(t *testing.T) {
	const origin = "http://localhost:8081"
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/carts", func(w http.ResponseWriter, r *http.Request) {
		if !NativeOrAdmitted(r) {
			t.Fatal("valid browser refused")
		}
		other := r.Clone(r.Context())
		other.Header.Del("Origin")
		if NativeOrAdmitted(other) {
			t.Error("browser context converted into native admission")
		}
		w.WriteHeader(http.StatusNoContent)
	})
	r := httptest.NewRequest(http.MethodGet, "/v1/carts", nil)
	r.Header.Set("Origin", origin)
	w := httptest.NewRecorder()
	Private(mux, map[string]bool{origin: true}).ServeHTTP(w, r)
	if w.Code != http.StatusNoContent {
		t.Fatalf("status=%d", w.Code)
	}
}

func TestPrivateTransportRejectsNoncanonicalPathWithoutRedirect(t *testing.T) {
	const origin = "http://localhost:8081"
	const canonical = "/v1/carts/store-a"
	for _, h2 := range []bool{false, true} {
		name := "HTTP1"
		if h2 {
			name = "HTTP2"
		}
		t.Run(name, func(t *testing.T) {
			var calls, fallbackCalls atomic.Int32
			mux := http.NewServeMux()
			owner := func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.WriteHeader(http.StatusNoContent)
			}
			mux.HandleFunc("GET /v1/carts/{storeID}", owner)
			mux.HandleFunc("PUT /v1/carts/{storeID}", owner)
			fallback := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				fallbackCalls.Add(1)
				w.WriteHeader(http.StatusNotFound)
			})
			server := httptest.NewUnstartedServer(PrivateMux(mux, map[string]bool{origin: true}, fallback, "/v1/carts/"))
			server.EnableHTTP2 = h2
			server.StartTLS()
			defer server.Close()
			client := server.Client()
			client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
			for _, method := range []string{http.MethodGet, http.MethodPut} {
				for _, tc := range []struct {
					path  string
					valid bool
				}{
					{canonical, true},
					{"/v1/carts//store-a", false},
					{"/v1/carts/./store-a", false},
					{"/v1/carts/../carts/store-a", false},
					{"/v1/carts/%2e/store-a", false},
					{"/v1/carts/%2e%2e/carts/store-a", false},
					{canonical + "/", false},
				} {
					for _, browser := range []bool{false, true} {
						before, beforeFallback := calls.Load(), fallbackCalls.Load()
						req, err := http.NewRequest(method, server.URL+tc.path, nil)
						if err != nil {
							t.Fatal(err)
						}
						if browser {
							req.Header.Set("Origin", origin)
						}
						res, err := client.Do(req)
						if err != nil {
							t.Fatal(err)
						}
						res.Body.Close()
						want, ownerCalls := 400, int32(0)
						wantOrigin := ""
						if browser {
							want = 403
						}
						if tc.valid {
							want, ownerCalls = 204, 1
							if browser {
								wantOrigin = origin
							}
						}
						if res.StatusCode != want || res.Header.Get("Location") != "" ||
							res.Header.Get("Access-Control-Allow-Origin") != wantOrigin ||
							calls.Load()-before != ownerCalls || fallbackCalls.Load() != beforeFallback ||
							(res.ProtoMajor == 2) != h2 {
							t.Errorf("%s %s browser=%v: status=%d want=%d location=%q calls=%d fallback=%d", method, tc.path, browser, res.StatusCode, want, res.Header.Get("Location"), calls.Load()-before, fallbackCalls.Load()-beforeFallback)
						}
					}
				}
			}
		})
	}
}
