package identityaccess

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func fixtureBearer() string { return base64.RawURLEncoding.EncodeToString(make([]byte, 32)) }

func TestCustomerGrantUsesOnlyItsOwnerDecision(t *testing.T) {
	for _, operation := range []string{"listCurrentCustomerCarts", "listCurrentCustomerOrders", "readOrderPreparation", "listCurrentCustomerAddresses", "getCurrentCustomerAddress", "saveCurrentCustomerAddress", "evaluateCurrentCustomerDeliveryAddress", "reviewCurrentCustomerCheckout", "readCurrentCustomerCheckoutComposition", "recordCurrentCustomerCheckoutComposition", "listCurrentCustomerFavoriteStores", "getCurrentCustomerFavoriteStore", "setCurrentCustomerFavoriteStore"} {
		t.Run(operation, func(t *testing.T) {
			grant := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
			var calls atomic.Int64
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("Authorization") != "Bearer "+grant ||
					r.Header.Get("Origin") != "" || r.Header.Get("Cookie") != "" || r.Header.Get("X-Bthwani-Owner-Operation") != operation {
					t.Error("unexpected owner grant transport")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				fmt.Fprint(w, `{"actorId":"cart-customer","role":"customer","sessionExpiresAt":"2099-01-01T00:00:00Z"}`)
			}))
			defer server.Close()
			resolver, err := NewIdentitySessionHTTP(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := resolver.ResolveCurrentSession(t.Context(), grant); err != ErrUnauthorized {
				t.Fatal("native resolver accepted the owner grant")
			}
			if _, err := resolver.ResolveBrowserOwnerGrant(t.Context(), fixtureBearer(), operation); err != ErrUnauthorized {
				t.Fatal("owner resolver accepted a native bearer")
			}
			actor, err := resolver.ResolveBrowserOwnerGrant(t.Context(), grant, operation)
			if err != nil || actor.Subject != "cart-customer" || actor.Role != CustomerRole || calls.Load() != 1 {
				t.Fatal("owner grant did not resolve exactly its Customer")
			}
		})
	}
}

func TestOriginAdmission(t *testing.T) {
	for _, origin := range []string{"https://identity:3343", "https://identity.example", "http://localhost:3302", "http://127.0.0.1:3302/"} {
		t.Run(origin, func(t *testing.T) {
			if _, err := NewIdentitySessionHTTP(origin); err != nil {
				t.Fatal(err)
			}
		})
	}
	for _, origin := range []string{"", "https://:443", "http://localhost:0", "http://localhost:65536", "https://identity:3343#", "https://identity:", "http://elsewhere:3302", "https://u:p@identity", "https://identity/path", "https://identity?", "https://identity/#x", "https://identity/%2f"} {
		t.Run(origin, func(t *testing.T) {
			if _, err := NewIdentitySessionHTTP(origin); err != ErrInvalidOrigin {
				t.Fatalf("invalid origin admitted: %v", err)
			}
		})
	}
}

func TestCanonicalBearerBoundary(t *testing.T) {
	var calls atomic.Int64
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		if strings.Contains(r.URL.Path, "permissions") {
			fmt.Fprint(w, "{\"actorId\":\"actor-1\",\"permission\":\"operations\"}")
		} else {
			fmt.Fprint(w, "{\"actorId\":\"actor-1\",\"role\":\"operator\",\"sessionExpiresAt\":\"2099-01-01T00:00:00Z\"}")
		}
	}))
	defer s.Close()
	c, err := NewIdentitySessionHTTP(s.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{"", "short", fixtureBearer() + "=", fixtureBearer()[:42] + "B", " " + fixtureBearer(), fixtureBearer() + "\n", strings.Repeat("!", 43)} {
		t.Run(fmt.Sprintf("%q", token), func(t *testing.T) {
			before := calls.Load()
			if a, e := c.ResolveCurrentSession(context.Background(), token); e != ErrUnauthorized || a != (VerifiedActor{}) {
				t.Errorf("malformed session credential admitted: %v", e)
			}
			if e := c.RequireOperatorPermission(context.Background(), token, "actor-1", "operations"); e != ErrUnauthorized {
				t.Errorf("malformed grant credential admitted: %v", e)
			}
			if calls.Load() != before {
				t.Error("malformed credential crossed owner boundary")
			}
		})
	}
	if _, e := c.ResolveCurrentSession(context.Background(), fixtureBearer()); e != nil {
		t.Fatal(e)
	}
	if e := c.RequireOperatorPermission(context.Background(), fixtureBearer(), "actor-1", "operations"); e != nil {
		t.Fatal(e)
	}
}

func TestOwnerWireAdmission(t *testing.T) {
	type reply struct {
		name                    string
		status                  int
		cache, media            []string
		encoding, body, trailer string
		want                    error
	}
	for _, grant := range []bool{false, true} {
		good := "{\"actorId\":\"actor-1\",\"role\":\"operator\",\"sessionExpiresAt\":\"2099-01-01T00:00:00Z\"}"
		if grant {
			good = "{\"actorId\":\"actor-1\",\"permission\":\"operations\"}"
		}
		cases := []reply{
			{"valid", 200, []string{"no-store"}, []string{"application/json; charset=UTF-8"}, "", good, "", nil},
			{"401", 401, []string{"no-store"}, []string{"application/json"}, "", `{"error":"UNAUTHORIZED"}`, "", ErrUnauthorized},
			{"bare 401", 401, nil, nil, "", "", "", ErrIdentityUnavailable},
			{"wrong 401 body", 401, []string{"no-store"}, []string{"application/json"}, "", `{"error":"FORBIDDEN"}`, "", ErrIdentityUnavailable},
			{"missing 401 challenge", 401, []string{"no-store"}, []string{"application/json"}, "", `{"error":"UNAUTHORIZED"}`, "", ErrIdentityUnavailable},
			{"late 401 challenge", 401, []string{"no-store"}, []string{"application/json"}, "", `{"error":"UNAUTHORIZED"}`, "WWW-Authenticate", ErrIdentityUnavailable},
			{"503", 503, nil, nil, "", "", "", ErrIdentityUnavailable},
			{"redirect", 302, nil, nil, "", "", "", ErrIdentityUnavailable},
			{"missing cache", 200, nil, []string{"application/json"}, "", good, "", ErrIdentityUnavailable},
			{"duplicate cache", 200, []string{"no-store", "no-store"}, []string{"application/json"}, "", good, "", ErrIdentityUnavailable},
			{"wrong cache", 200, []string{"public"}, []string{"application/json"}, "", good, "", ErrIdentityUnavailable},
			{"ASCII case-insensitive cache", 200, []string{"NO-STORE"}, []string{"application/json"}, "", good, "", nil},
			{"Unicode cache case fold", 200, []string{"no-\u017ftore"}, []string{"application/json"}, "", good, "", ErrIdentityUnavailable},
			{"Unicode cache leading whitespace", 200, []string{"\u00a0no-store"}, []string{"application/json"}, "", good, "", ErrIdentityUnavailable},
			{"Unicode cache trailing whitespace", 200, []string{"no-store\u2003"}, []string{"application/json"}, "", good, "", ErrIdentityUnavailable},
			{"Unicode cache denial", 401, []string{"no-\u017ftore"}, []string{"application/json"}, "", `{"error":"UNAUTHORIZED"}`, "", ErrIdentityUnavailable},
			{"Unicode cache forbidden", 403, []string{"no-store\u00a0"}, []string{"application/json"}, "", `{"error":"FORBIDDEN"}`, "", ErrIdentityUnavailable},
			{"cache directive list outside owner profile", 200, []string{"no-store, public"}, []string{"application/json"}, "", good, "", ErrIdentityUnavailable},
			{"Unicode media whitespace", 200, []string{"no-store"}, []string{"application/json;\u00a0charset=utf-8"}, "", good, "", ErrIdentityUnavailable},
			{"duplicate media", 200, []string{"no-store"}, []string{"application/json", "application/json"}, "", good, "", ErrIdentityUnavailable},
			{"wrong media", 200, []string{"no-store"}, []string{"text/plain"}, "", good, "", ErrIdentityUnavailable},
			{"wrong charset", 200, []string{"no-store"}, []string{"application/json; charset=latin1"}, "", good, "", ErrIdentityUnavailable},
			{"duplicate charset", 200, []string{"no-store"}, []string{"application/json; charset=utf-8; charset=utf-8"}, "", good, "", ErrIdentityUnavailable},
			{"extended charset", 200, []string{"no-store"}, []string{"application/json; charset*=utf-8''utf-8"}, "", good, "", ErrIdentityUnavailable},
			{"trailing separator", 200, []string{"no-store"}, []string{"application/json;"}, "", good, "", ErrIdentityUnavailable},
			{"ambiguous denial", 401, []string{"no-store"}, []string{"application/json; charset=utf-8; charset=utf-8"}, "", `{"error":"UNAUTHORIZED"}`, "", ErrIdentityUnavailable},
			{"ambiguous forbidden", 403, []string{"no-store"}, []string{"application/json; charset*=utf-8''utf-8"}, "", `{"error":"FORBIDDEN"}`, "", ErrIdentityUnavailable},
			{"encoded", 200, []string{"no-store"}, []string{"application/json"}, "gzip", good, "", ErrIdentityUnavailable},
			{"empty", 200, []string{"no-store"}, []string{"application/json"}, "", "", "", ErrIdentityUnavailable},
			{"oversize", 200, []string{"no-store"}, []string{"application/json"}, "", good + strings.Repeat(" ", 4096), "", ErrIdentityUnavailable},
			{"duplicate field", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "{", "{\"actorId\":\"other\",", 1), "", ErrIdentityUnavailable},
			{"unknown field", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "{", "{\"extra\":1,", 1), "", ErrIdentityUnavailable},
			{"case mismatch", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "actorId", "ActorId", 1), "", ErrIdentityUnavailable},
			{"null actor", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "\"actor-1\"", "null", 1), "", ErrIdentityUnavailable},
			{"trailing value", 200, []string{"no-store"}, []string{"application/json"}, "", good + "{}", "", ErrIdentityUnavailable},
			{"late cache", 200, []string{"no-store"}, []string{"application/json"}, "", good, "Cache-Control", ErrIdentityUnavailable},
			{"late media", 200, []string{"no-store"}, []string{"application/json"}, "", good, "Content-Type", ErrIdentityUnavailable},
			{"late encoding", 200, []string{"no-store"}, []string{"application/json"}, "", good, "Content-Encoding", ErrIdentityUnavailable},
		}
		denied := ErrIdentityUnavailable
		if grant {
			denied = ErrForbidden
		}
		cases = append(cases, reply{"403", 403, []string{"no-store"}, []string{"application/json"}, "", `{"error":"FORBIDDEN"}`, "", denied}, reply{"bare 403", 403, nil, nil, "", "", "", ErrIdentityUnavailable}, reply{"wrong 403 body", 403, []string{"no-store"}, []string{"application/json"}, "", `{"error":"UNAUTHORIZED"}`, "", ErrIdentityUnavailable})
		if grant {
			cases = append(cases, reply{"wrong actor", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "actor-1", "actor-2", 1), "", ErrForbidden}, reply{"wrong permission", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "operations", "finance", 1), "", ErrForbidden},
				reply{"unknown permission", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "operations", "administrator", 1), "", ErrIdentityUnavailable},
				reply{"invalid grant actor", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "actor-1", " actor-1", 1), "", ErrIdentityUnavailable},
				reply{"known non-DSH scope", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "operations", "marketing", 1), "", ErrForbidden})
		} else {
			cases = append(cases, reply{"expired", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "2099", "2000", 1), "", ErrIdentityUnavailable}, reply{"unknown role", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "operator", "administrator", 1), "", ErrIdentityUnavailable}, reply{"bad actor", 200, []string{"no-store"}, []string{"application/json"}, "", strings.Replace(good, "actor-1", " actor-1", 1), "", ErrIdentityUnavailable})
		}
		for _, tc := range cases {
			t.Run(fmt.Sprintf("grant=%t/%s", grant, tc.name), func(t *testing.T) {
				s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					path := "/v1/sessions/current"
					if grant {
						path = "/v1/operators/me/permissions/operations"
					}
					if r.Method != "GET" || r.URL.Path != path || r.Header.Get("Authorization") != "Bearer "+fixtureBearer() || r.Header.Get("Accept-Encoding") != "identity" || r.Header.Get("Cache-Control") != "no-store" || r.Header.Get("Accept") != "application/json" {
						t.Error("owner wire contract mismatch")
					}
					for _, v := range tc.cache {
						w.Header().Add("Cache-Control", v)
					}
					for _, v := range tc.media {
						w.Header().Add("Content-Type", v)
					}
					if tc.encoding != "" {
						w.Header().Set("Content-Encoding", tc.encoding)
					}
					if tc.trailer != "" {
						w.Header().Set("Trailer", tc.trailer)
					}
					if tc.status == 401 && tc.name != "missing 401 challenge" {
						w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
					}
					if tc.status == 302 {
						w.Header().Set("Location", "/unexpected")
					}
					w.WriteHeader(tc.status)
					fmt.Fprint(w, tc.body)
					if tc.trailer != "" {
						w.Header().Set(tc.trailer, "late")
					}
				}))
				defer s.Close()
				c, e := NewIdentitySessionHTTP(s.URL)
				if e != nil {
					t.Fatal(e)
				}
				if grant {
					e = c.RequireOperatorPermission(context.Background(), fixtureBearer(), "actor-1", "operations")
				} else {
					var a VerifiedActor
					a, e = c.ResolveCurrentSession(context.Background(), fixtureBearer())
					if e == nil && a != (VerifiedActor{Subject: "actor-1", Role: OperatorRole}) {
						t.Errorf("unexpected actor %+v", a)
					}
					if e != nil && a != (VerifiedActor{}) {
						t.Error("actor returned on rejection")
					}
				}
				if e != tc.want {
					t.Fatalf("got %v want %v", e, tc.want)
				}
			})
		}
	}
}

func TestOwnerLiveDecisions(t *testing.T) {
	var revoked atomic.Bool
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if revoked.Load() {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
			w.WriteHeader(401)
			fmt.Fprint(w, `{"error":"UNAUTHORIZED"}`)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, "{\"actorId\":\"actor-1\",\"role\":\"captain\",\"sessionExpiresAt\":\"2099-01-01T00:00:00Z\"}")
	}))
	c, e := NewIdentitySessionHTTP(s.URL)
	if e != nil {
		t.Fatal(e)
	}
	a, e := c.ResolveCurrentSession(context.Background(), fixtureBearer())
	if e != nil || a.Role != CaptainRole {
		t.Fatalf("%+v %v", a, e)
	}
	revoked.Store(true)
	if _, e = c.ResolveCurrentSession(context.Background(), fixtureBearer()); e != ErrUnauthorized {
		t.Fatal(e)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, e = c.ResolveCurrentSession(ctx, fixtureBearer()); e != ErrIdentityUnavailable {
		t.Fatal(e)
	}
	s.Close()
	if _, e = c.ResolveCurrentSession(context.Background(), fixtureBearer()); e != ErrIdentityUnavailable {
		t.Fatal(e)
	}
	var nilClient *IdentitySessionHTTP
	if _, e = nilClient.ResolveCurrentSession(context.Background(), fixtureBearer()); e != ErrIdentityUnavailable {
		t.Fatal(e)
	}
	if e = nilClient.RequireOperatorPermission(context.Background(), fixtureBearer(), "actor-1", "operations"); e != ErrIdentityUnavailable {
		t.Fatal(e)
	}
	if e = c.RequireOperatorPermission(context.Background(), fixtureBearer(), "actor-1", "marketing"); e != ErrForbidden {
		t.Fatal(e)
	}
	if e = c.RequireOperatorPermission(context.Background(), fixtureBearer(), " actor-1", "operations"); e != ErrForbidden {
		t.Fatal(e)
	}
}

func TestCanonicalActorIDs(t *testing.T) {
	for _, id := range []string{"actor-1", "عربي", strings.Repeat("a", 128)} {
		if !ValidActorID(id) {
			t.Errorf("rejected %q", id)
		}
	}
	for _, id := range []string{"", " actor", "actor ", "a\n", string([]byte{255}), strings.Repeat("a", 129)} {
		if ValidActorID(id) {
			t.Errorf("admitted %q", id)
		}
	}
}

func TestAllOwnerRoles(t *testing.T) {
	for role, want := range map[string]ActorRole{"merchant": MerchantRole, "operator": OperatorRole, "customer": CustomerRole, "captain": CaptainRole} {
		t.Run(role, func(t *testing.T) {
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				fmt.Fprintf(w, "{\"actorId\":\"actor-1\",\"role\":%q,\"sessionExpiresAt\":%q}", role, time.Now().Add(time.Hour).UTC().Format(time.RFC3339))
			}))
			defer s.Close()
			c, e := NewIdentitySessionHTTP(s.URL)
			if e != nil {
				t.Fatal(e)
			}
			a, e := c.ResolveCurrentSession(context.Background(), fixtureBearer())
			if e != nil || a.Role != want {
				t.Fatalf("%+v %v", a, e)
			}
		})
	}
}

func TestOwnerFramingAndTransport(t *testing.T) {
	for _, mode := range []string{"chunked", "truncated", "untrusted-tls", "redirect"} {
		t.Run(mode, func(t *testing.T) {
			var destinationCalls atomic.Int64
			destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { destinationCalls.Add(1); w.WriteHeader(200) }))
			defer destination.Close()
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				body := "{\"actorId\":\"actor-1\",\"role\":\"operator\",\"sessionExpiresAt\":\"2099-01-01T00:00:00Z\"}"
				switch mode {
				case "redirect":
					http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
					return
				case "truncated":
					w.Header().Set("Content-Length", "300")
				case "chunked":
					w.(http.Flusher).Flush()
				}
				fmt.Fprint(w, body)
			})
			var s *httptest.Server
			if mode == "untrusted-tls" {
				s = httptest.NewTLSServer(handler)
			} else {
				s = httptest.NewServer(handler)
			}
			defer s.Close()
			c, e := NewIdentitySessionHTTP(s.URL)
			if e != nil {
				t.Fatal(e)
			}
			transport := c.client.Transport.(*http.Transport)
			if transport.Proxy != nil || !transport.DisableCompression || transport.TLSClientConfig.InsecureSkipVerify {
				t.Fatal("unsafe transport")
			}
			_, e = c.ResolveCurrentSession(context.Background(), fixtureBearer())
			if mode == "chunked" {
				if e != nil {
					t.Fatal(e)
				}
			} else if e != ErrIdentityUnavailable {
				t.Fatal(e)
			}
			if destinationCalls.Load() != 0 {
				t.Fatal("redirect followed")
			}
		})
	}
}

func TestAllDSHGrantScopes(t *testing.T) {
	for _, scope := range []string{"operations", "platform_policies", "hr", "merchant", "finance", "catalog"} {
		t.Run(scope, func(t *testing.T) {
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/v1/operators/me/permissions/"+scope {
					t.Error("wrong scope path")
				}
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprintf(w, "{\"actorId\":\"actor-1\",\"permission\":%q}", scope)
			}))
			defer s.Close()
			c, e := NewIdentitySessionHTTP(s.URL)
			if e != nil {
				t.Fatal(e)
			}
			if e = c.RequireOperatorPermission(context.Background(), fixtureBearer(), "actor-1", scope); e != nil {
				t.Fatal(e)
			}
		})
	}
}

func TestAuthorizationHeaderAdmission(t *testing.T) {
	canonical := strings.Repeat("A", 43)
	for _, tc := range []struct {
		name   string
		values []string
		want   bool
	}{
		{"canonical", []string{"Bearer " + canonical}, true},
		{"absent", nil, false}, {"empty", []string{""}, false},
		{"duplicate", []string{"Bearer " + canonical, "Bearer " + canonical}, false},
		{"padding", []string{"Bearer " + canonical + "="}, false},
		{"noncanonical final bits", []string{"Bearer " + strings.Repeat("A", 42) + "B"}, false},
		{"short", []string{"Bearer valid"}, false},
		{"scheme", []string{"bearer " + canonical}, false},
		{"leading whitespace", []string{"Bearer  " + canonical}, false},
		{"trailing whitespace", []string{"Bearer " + canonical + " "}, false},
		{"newline", []string{"Bearer " + canonical[:21] + "\n" + canonical[21:]}, false},
		{"comma", []string{"Bearer " + canonical + ",Bearer " + canonical}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := http.Header{}
			for _, v := range tc.values {
				h.Add("Authorization", v)
			}
			got, ok := Bearer(h)
			if ok != tc.want || (ok && got != canonical) || (!ok && got != "") {
				t.Fatalf("admission=%t token returned=%t", ok, got != "")
			}
		})
	}
}

func TestOperatorBrowserGrantsUseExactOwnerDecision(t *testing.T) {
	for _, op := range []string{"listOperatorStorePublicationReview", "listCompanyEmployees", "registerCompanyEmployee", "getCompanyEmployee", "changeCompanyEmployeeProfile", "listCompanyEmployeeProfileChanges", "getCompanyEmployeeRegistrationAudit"} {
		t.Run(op, func(t *testing.T) {
			grant := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
			var status, calls atomic.Int64
			var foreign atomic.Bool
			status.Store(200)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Path != "/v1/internal/browser/owner-session" || r.Header.Get("X-Bthwani-Owner-Operation") != op || r.Header.Get("Authorization") != "Bearer "+grant || r.Header.Get("Cookie") != "" {
					t.Error("grant escaped exact owner operation")
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				code := int(status.Load())
				w.WriteHeader(code)
				if code == 403 {
					fmt.Fprint(w, `{"error":"FORBIDDEN"}`)
					return
				}
				role := "operator"
				if foreign.Load() {
					role = "merchant"
				}
				fmt.Fprintf(w, `{"actorId":"operator-a","role":%q,"sessionExpiresAt":"2099-01-01T00:00:00Z"}`, role)
			}))
			defer server.Close()
			identity, err := NewIdentitySessionHTTP(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = identity.ResolveBrowserOwnerGrant(t.Context(), fixtureBearer(), op); err != ErrUnauthorized || calls.Load() != 0 {
				t.Fatal("native bearer crossed browser boundary", err)
			}
			principal, err := identity.ResolveBrowserOwnerGrant(t.Context(), grant, op)
			if err != nil || principal.Subject != "operator-a" || principal.Role != OperatorRole {
				t.Fatal("wrong principal", principal, err)
			}
			status.Store(403)
			if _, err = identity.ResolveBrowserOwnerGrant(t.Context(), grant, op); err != ErrForbidden {
				t.Fatal("Operator revocation not preserved", err)
			}
			status.Store(200)
			foreign.Store(true)
			if _, err = identity.ResolveBrowserOwnerGrant(t.Context(), grant, op); err != ErrIdentityUnavailable {
				t.Fatal("cross-role response admitted", err)
			}
			if calls.Load() != 3 {
				t.Fatal("unexpected owner dispatch count", calls.Load())
			}
		})
	}
}

func TestIdentitySessionPrecisionMatchesOwnerReceipt(t *testing.T) {
	for _, tc := range []struct {
		stamp string
		valid bool
	}{
		{"2099-01-01T00:00:00.123456789Z", true},
		{"2099-01-01T03:00:00.123456789+03:00", true},
		{"2099-01-01T00:00:00.1234567891Z", false},
		{"2099-01-01T00:00:00.1234567890Z", false},
		{"2099-01-01T00:00:00,1234567891Z", false},
		{"2099-01-01T00:00:00,1Z", false},
		{"2099-01-01T0:00:00Z", false},
		{"2099-01-01T00:00:00+24:00", false},
		{"2099-01-01T00:00:00+00:60", false},
		{"2099-02-29T00:00:00Z", false},
		{"2099-01-01T24:00:00Z", false},
		{"2099-01-01T00:00:60Z", false},
		{"2099-01-01T00:00:00.1-03:30", true},
		{"2099-01-01T00:00:00Z", true},
	} {
		t.Run(tc.stamp, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				fmt.Fprintf(w, `{"actorId":"actor-a","role":"customer","sessionExpiresAt":%q}`, tc.stamp)
			}))
			defer server.Close()
			client, err := NewIdentitySessionHTTP(server.URL)
			if err != nil {
				t.Fatal(err)
			}
			for _, browser := range []bool{false, true} {
				var actor VerifiedActor
				if browser {
					actor, err = client.ResolveBrowserOwnerGrant(t.Context(), base64.RawURLEncoding.EncodeToString(make([]byte, 68)), "listCurrentCustomerCarts")
				} else {
					actor, err = client.ResolveCurrentSession(t.Context(), fixtureBearer())
				}
				if tc.valid {
					if err != nil || actor.Subject != "actor-a" {
						t.Fatalf("valid expiry rejected browser=%t: %+v %v", browser, actor, err)
					}
				} else if err != ErrIdentityUnavailable || actor != (VerifiedActor{}) {
					t.Errorf("unrepresentable owner expiry admitted browser=%t: %+v %v", browser, actor, err)
				}
			}
		})
	}
}
