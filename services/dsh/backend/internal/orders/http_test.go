package orders

import (
	"context"
	"database/sql"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

func TestOrderReadQueryAdmission(t *testing.T) {
	order := "/v1/stores/store-a/orders/order-" + strings.Repeat("0", 32) + "/preparation"
	for _, route := range []struct {
		name, pattern, path string
		handler             http.Handler
	}{
		{"preparation", PreparationPath, order, NewPreparationHandler(nil, "dsh_test_proof", nil)},
		{"customer", CustomerDirectoryPath, CustomerDirectoryPath, NewCustomerDirectoryHandler(nil, "dsh_test_proof", nil)},
		{"merchant", MerchantDirectoryPath, "/v1/stores/store-a/orders", NewMerchantDirectoryHandler(nil, "dsh_test_proof", nil)},
	} {
		t.Run(route.name, func(t *testing.T) {
			mux := http.NewServeMux()
			mux.Handle(route.pattern, route.handler)
			for _, suffix := range []string{"?", "?unexpected=1", "?after=", "?after=bad&after=bad"} {
				w := httptest.NewRecorder()
				mux.ServeHTTP(w, httptest.NewRequest(http.MethodGet, route.path+suffix, nil))
				if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "INVALID_REQUEST") {
					t.Errorf("%s: got %d %s; want INVALID_REQUEST", suffix, w.Code, w.Body.String())
				}
			}
		})
	}
}

type orderIdentity func(context.Context, string) (identityaccess.VerifiedActor, error)

func (f orderIdentity) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	return f(ctx, token)
}

func TestOrderReadMissingOwnerConfiguration(t *testing.T) {
	order := "/v1/stores/store-a/orders/order-" + strings.Repeat("0", 32) + "/preparation"
	for _, route := range []struct {
		name, pattern, path string
		newHandler          func(*sql.DB, string, sessionResolver) http.Handler
		role                identityaccess.ActorRole
	}{
		{"preparation", PreparationPath, order, NewPreparationHandler, identityaccess.CustomerRole},
		{"customer", CustomerDirectoryPath, CustomerDirectoryPath, NewCustomerDirectoryHandler, identityaccess.CustomerRole},
		{"merchant", MerchantDirectoryPath, "/v1/stores/store-a/orders", NewMerchantDirectoryHandler, identityaccess.MerchantRole},
	} {
		t.Run(route.name, func(t *testing.T) {
			calls := 0
			identity := orderIdentity(func(context.Context, string) (identityaccess.VerifiedActor, error) {
				calls++
				return identityaccess.VerifiedActor{Subject: "actor-a", Role: route.role}, nil
			})
			for _, tc := range []struct {
				name     string
				db       *sql.DB
				schema   string
				identity sessionResolver
			}{
				{"missing-db", nil, "dsh_test_proof", identity},
				{"missing-identity", new(sql.DB), "dsh_test_proof", nil},
				{"unadmitted-schema", new(sql.DB), "dsh", identity},
			} {
				t.Run(tc.name, func(t *testing.T) {
					mux := http.NewServeMux()
					mux.Handle(route.pattern, route.newHandler(tc.db, tc.schema, tc.identity))
					r := httptest.NewRequest(http.MethodGet, route.path, nil)
					r.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(make([]byte, 32)))
					w := httptest.NewRecorder()
					mux.ServeHTTP(w, r)
					if w.Code != 503 || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), "OWNER_UNAVAILABLE") || calls != 0 {
						t.Fatalf("got %d %s, identity calls %d", w.Code, w.Body.String(), calls)
					}
				})
			}
		})
	}
}

type operationsIdentity struct {
	orderIdentity
	check    func(string, string, string) error
	checkSet func(string, string, []string) error
}

func (i operationsIdentity) RequireOperatorPermission(_ context.Context, token, actor, permission string) error {
	return i.check(token, actor, permission)
}

func (i operationsIdentity) RequireOperatorPermissions(_ context.Context, token, actor string, scopes []string) error {
	return i.checkSet(token, actor, scopes)
}

func TestOrderPreparationRequiresCurrentOperationsPermission(t *testing.T) {
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for _, tc := range []struct {
		name   string
		err    error
		status int
	}{
		{"denied", identityaccess.ErrForbidden, http.StatusForbidden},
		{"revoked", identityaccess.ErrUnauthorized, http.StatusUnauthorized},
		{"unavailable", identityaccess.ErrIdentityUnavailable, http.StatusServiceUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			checks := 0
			identity := operationsIdentity{orderIdentity: func(context.Context, string) (identityaccess.VerifiedActor, error) {
				return identityaccess.VerifiedActor{Subject: "ops-a", Role: identityaccess.OperatorRole}, nil
			}, check: func(gotToken, actor, permission string) error {
				checks++
				if gotToken != token || actor != "ops-a" || permission != "operations" {
					t.Fatalf("wrong permission query for %s, %s", actor, permission)
				}
				return tc.err
			}}
			mux := http.NewServeMux()
			mux.Handle(PreparationPath, NewPreparationHandler(new(sql.DB), "dsh_test_proof", identity))
			r := httptest.NewRequest(http.MethodGet, "/v1/stores/store-a/orders/order-"+strings.Repeat("0", 32)+"/preparation", nil)
			r.Header.Set("Authorization", "Bearer "+token)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, r)
			if w.Code != tc.status || checks != 1 || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("got %d %s, permission checks %d", w.Code, w.Body, checks)
			}
		})
	}
}

type orderBrowserIdentity struct {
	orderIdentity
	resolve func(context.Context, string, string) (identityaccess.VerifiedActor, error)
}

func (i orderBrowserIdentity) ResolveBrowserOwnerGrant(ctx context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
	return i.resolve(ctx, token, operation)
}

func TestBrowserOrderReadsUseOnlyExactCustomerGrant(t *testing.T) {
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	for _, route := range []struct {
		path, pattern, operation string
		handler                  func(*sql.DB, string, sessionResolver) http.Handler
	}{
		{CustomerDirectoryPath, CustomerDirectoryPath, "listCurrentCustomerOrders", NewCustomerDirectoryHandler},
		{"/v1/stores/store-a/orders/order-" + strings.Repeat("0", 32) + "/preparation", PreparationPath, "readOrderPreparation", NewPreparationHandler},
		{"/v1/stores/store-a/orders", MerchantDirectoryPath, "", NewMerchantDirectoryHandler},
	} {
		t.Run(route.path, func(t *testing.T) {
			for _, decision := range []struct {
				name   string
				actor  identityaccess.VerifiedActor
				err    error
				status int
			}{
				{name: "revoked", err: identityaccess.ErrUnauthorized, status: 401},
				{name: "forbidden", err: identityaccess.ErrForbidden, status: 403},
				{name: "unavailable", err: identityaccess.ErrIdentityUnavailable, status: 503},
				{name: "foreign role", actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, status: 403},
				{name: "malformed principal", actor: identityaccess.VerifiedActor{Role: identityaccess.CustomerRole}, status: 503},
			} {
				t.Run(decision.name, func(t *testing.T) {
					calls := 0
					identity := orderBrowserIdentity{
						orderIdentity: func(context.Context, string) (identityaccess.VerifiedActor, error) {
							t.Fatal("browser grant entered native resolver")
							return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
						},
						resolve: func(_ context.Context, got, operation string) (identityaccess.VerifiedActor, error) {
							calls++
							if got != token || operation != route.operation {
								t.Fatal("wrong browser grant purpose", operation)
							}
							return decision.actor, decision.err
						},
					}
					mux := http.NewServeMux()
					mux.Handle(route.pattern, route.handler(new(sql.DB), "dsh_test_proof", identity))
					req := httptest.NewRequest(http.MethodGet, route.path, nil)
					req.Header.Set("Authorization", "Bearer "+token)
					req.Header.Set("X-Bthwani-Owner-Operation", "replaceCurrentCustomerCart")
					rec := httptest.NewRecorder()
					mux.ServeHTTP(rec, req)
					want, callsWant := decision.status, 1
					if route.operation == "" {
						want, callsWant = 401, 0
					}
					if rec.Code != want || calls != callsWant || rec.Header().Get("Cache-Control") != "no-store" {
						t.Fatalf("status=%d calls=%d want=%d/%d", rec.Code, calls, want, callsWant)
					}
				})
			}
			t.Run("ambiguous credential", func(t *testing.T) {
				identity := orderIdentity(func(context.Context, string) (identityaccess.VerifiedActor, error) {
					t.Fatal("ambiguous credentials reached native resolver")
					return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
				})
				mux := http.NewServeMux()
				mux.Handle(route.pattern, route.handler(new(sql.DB), "dsh_test_proof", identity))
				req := httptest.NewRequest(http.MethodGet, route.path, nil)
				req.Header.Add("Authorization", "Bearer "+token)
				req.Header.Add("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(make([]byte, 32)))
				rec := httptest.NewRecorder()
				mux.ServeHTTP(rec, req)
				if rec.Code != 401 {
					t.Fatalf("ambiguous credential admitted: %d", rec.Code)
				}
			})
		})
	}
}

func TestOperatorBrowserPreparationUsesCurrentExactGrantOnly(t *testing.T) {
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	for _, tc := range []struct {
		name   string
		kind   orderReadKind
		op     string
		role   identityaccess.ActorRole
		err    error
		want   bool
		status int
	}{
		{"preparation", preparationRead, "readOrderPreparation", identityaccess.OperatorRole, nil, true, 200},
		{"stage target", stageTargetRead, "readOrderStageTarget", identityaccess.OperatorRole, nil, true, 200},
		{"stage customer", stageTargetRead, "readOrderStageTarget", identityaccess.CustomerRole, nil, false, 403},
		{"stage withdrawn", stageTargetRead, "readOrderStageTarget", identityaccess.OperatorRole, identityaccess.ErrForbidden, false, 403},
		{"stage expired", stageTargetRead, "readOrderStageTarget", identityaccess.OperatorRole, identityaccess.ErrUnauthorized, false, 401},
		{"stage unavailable", stageTargetRead, "readOrderStageTarget", identityaccess.OperatorRole, identityaccess.ErrIdentityUnavailable, false, 503},
		{"stage wrong purpose", stageTargetRead, "readOrderPreparation", identityaccess.OperatorRole, nil, false, 403},
		{"customer directory", customerDirectoryRead, "listCurrentCustomerOrders", identityaccess.OperatorRole, nil, false, 403},
		{"merchant directory", merchantDirectoryRead, "readOrderPreparation", identityaccess.OperatorRole, nil, false, 403},
		{"withdrawn", preparationRead, "readOrderPreparation", identityaccess.OperatorRole, identityaccess.ErrForbidden, false, 403},
		{"expired", preparationRead, "readOrderPreparation", identityaccess.OperatorRole, identityaccess.ErrUnauthorized, false, 401},
		{"unavailable", preparationRead, "readOrderPreparation", identityaccess.OperatorRole, identityaccess.ErrIdentityUnavailable, false, 503},
		{"foreign role", preparationRead, "readOrderPreparation", identityaccess.MerchantRole, nil, false, 403},
		{"customer", preparationRead, "readOrderPreparation", identityaccess.CustomerRole, nil, true, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			identity := orderBrowserIdentity{orderIdentity: func(context.Context, string) (identityaccess.VerifiedActor, error) {
				t.Fatal("native credential resolution")
				return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
			},
				resolve: func(_ context.Context, got, operation string) (identityaccess.VerifiedActor, error) {
					calls++
					if got != token || operation != tc.op {
						t.Fatal("wrong owner purpose", operation)
					}
					return identityaccess.VerifiedActor{Subject: "actor-a", Role: tc.role}, tc.err
				}}
			w := httptest.NewRecorder()
			actor, ok := verifyOrderViewer(t.Context(), w, identity, orderReadCredential{token: token, operation: tc.op}, tc.kind)
			if ok != tc.want || w.Code != tc.status || calls != 1 {
				t.Fatalf("admission=%t status=%d calls=%d", ok, w.Code, calls)
			}
			if ok && actor.Role != tc.role {
				t.Fatal("wrong owner actor")
			}
		})
	}
}

func TestStageTargetBrowserBoundary(t *testing.T) {
	const origin = "http://localhost:13000"
	const path = "/v1/operators/order-stage-targets/CUSTOMER_PICKUP/CREATED"
	grant := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	bearer := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	calls := 0
	identity := orderBrowserIdentity{
		orderIdentity: func(context.Context, string) (identityaccess.VerifiedActor, error) {
			t.Fatal("browser entered native identity")
			return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
		},
		resolve: func(_ context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
			calls++
			if token != grant || operation != "readOrderStageTarget" {
				t.Fatal("wrong stage target grant purpose")
			}
			return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
		},
	}
	mux := http.NewServeMux()
	handler := NewStageTargetHandler(new(sql.DB), "dsh_test_proof", identity)
	mux.Handle("GET "+StageTargetPath, handler)
	mux.Handle(StageTargetPath, handler)
	boundary := browseraccess.Private(mux, map[string]bool{origin: true})
	for _, tc := range []struct {
		method, token, from, target string
		wrapped                     bool
		want, calls                 int
	}{
		{"GET", grant, origin, path, true, 403, 1},
		{"GET", bearer, origin, path, true, 403, 1},
		{"GET", grant, "http://foreign.invalid", path, true, 403, 1},
		{"GET", grant, origin, path, false, 403, 1},
		{"GET", grant, origin, path + "?version=01", true, 400, 1},
		{"PATCH", grant, origin, path, true, 403, 1},
	} {
		r := httptest.NewRequest(tc.method, tc.target, nil)
		r.Header.Set("Origin", tc.from)
		r.Header.Set("Authorization", "Bearer "+tc.token)
		w := httptest.NewRecorder()
		if tc.wrapped {
			boundary.ServeHTTP(w, r)
		} else {
			mux.ServeHTTP(w, r)
		}
		if w.Code != tc.want || calls != tc.calls {
			t.Fatalf("%+v status=%d calls=%d", tc, w.Code, calls)
		}
	}
}

func TestStageTargetReadAdmission(t *testing.T) {
	const path = "/v1/operators/order-stage-targets/BTHWANI_CAPTAIN/CREATED"
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	for _, tc := range []struct {
		name, method, path, origin, cookie, token string
		role                                      identityaccess.ActorRole
		denyAt, want, checks                      int
	}{
		{name: "missing credential", method: "GET", path: path, want: 401},
		{name: "write not admitted", method: "PATCH", path: path, token: token, want: 405},
		{name: "wrong mode", method: "GET", path: "/v1/operators/order-stage-targets/BOGUS/CREATED", token: token, want: 400},
		{name: "wrong readiness", method: "GET", path: "/v1/operators/order-stage-targets/CUSTOMER_PICKUP/READY_FOR_DISPATCH", token: token, want: 400},
		{name: "empty version", method: "GET", path: path + "?version=", token: token, want: 400},
		{name: "zero version", method: "GET", path: path + "?version=0", token: token, want: 400},
		{name: "noncanonical version", method: "GET", path: path + "?version=01", token: token, want: 400},
		{name: "fractional version", method: "GET", path: path + "?version=1.0", token: token, want: 400},
		{name: "unsafe version", method: "GET", path: path + "?version=9007199254740992", token: token, want: 400},
		{name: "duplicate version", method: "GET", path: path + "?version=1&version=2", token: token, want: 400},
		{name: "unknown query", method: "GET", path: path + "?other=1", token: token, want: 400},
		{name: "empty query", method: "GET", path: path + "?", token: token, want: 400},
		{name: "cookie", method: "GET", path: path, token: token, cookie: "session=untrusted", want: 403},
		{name: "browser not admitted", method: "GET", path: path, token: token, origin: "http://operator.bthwani.localhost:3000", want: 403},
		{name: "customer denied", method: "GET", path: path, token: token, role: identityaccess.CustomerRole, want: 403},
		{name: "merchant denied", method: "GET", path: path, token: token, role: identityaccess.MerchantRole, want: 403},
		{name: "captain denied", method: "GET", path: path, token: token, role: identityaccess.CaptainRole, want: 403},
		{name: "missing platform policies", method: "GET", path: path, token: token, role: identityaccess.OperatorRole, denyAt: 1, want: 403, checks: 1},
		{name: "missing operations", method: "GET", path: path + "?version=1", token: token, role: identityaccess.OperatorRole, denyAt: 2, want: 403, checks: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			checks := 0
			identity := operationsIdentity{orderIdentity: func(context.Context, string) (identityaccess.VerifiedActor, error) {
				return identityaccess.VerifiedActor{Subject: "stage-operator", Role: tc.role}, nil
			}, check: func(string, string, string) error { t.Fatal("split grant read"); return identityaccess.ErrForbidden }, checkSet: func(gotToken, actor string, scopes []string) error {
				checks++
				if gotToken != token || actor != "stage-operator" || len(scopes) != 2 || scopes[0] != "platform_policies" || scopes[1] != "operations" {
					t.Fatalf("unexpected compound decision %v", scopes)
				}
				if tc.denyAt != 0 {
					return identityaccess.ErrForbidden
				}
				t.Fatal("permission check should have been denied before storage")
				return nil
			}}
			mux := http.NewServeMux()
			mux.Handle(StageTargetPath, NewStageTargetHandler(new(sql.DB), "dsh_test_proof", identity))
			request := httptest.NewRequest(tc.method, tc.path, nil)
			if tc.token != "" {
				request.Header.Set("Authorization", "Bearer "+tc.token)
			}
			if tc.origin != "" {
				request.Header.Set("Origin", tc.origin)
			}
			if tc.cookie != "" {
				request.Header.Set("Cookie", tc.cookie)
			}
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, request)
			if w.Code != tc.want || checks != tc.checks || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d body=%s checks=%d; want %d/%d", w.Code, w.Body, checks, tc.want, tc.checks)
			}
			if tc.method == "PATCH" && w.Header().Get("Allow") != "GET" {
				t.Fatal("write advertised")
			}
		})
	}
}
