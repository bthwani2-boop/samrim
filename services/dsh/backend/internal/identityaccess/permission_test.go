package identityaccess

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
)

func TestCurrentGrantLifecycle(t *testing.T) {
	tokenA := fixtureBearer()
	raw := make([]byte, 32)
	raw[0] = 1
	tokenB := base64.RawURLEncoding.EncodeToString(raw)
	var stage atomic.Int32
	var calls atomic.Int32
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodGet || r.URL.RawQuery != "" ||
			r.Header.Get("Accept") != "application/json" || r.Header.Get("Cache-Control") != "no-store" {
			t.Error("incorrect owner request")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		actor := ""
		switch r.Header.Get("Authorization") {
		case "Bearer " + tokenA:
			actor = "operator-a"
		case "Bearer " + tokenB:
			actor = "operator-b"
		default:
			t.Error("unexpected credential")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"error":"UNAUTHORIZED"}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		state := stage.Load()
		switch r.URL.Path {
		case "/v1/operators/me/permissions/platform_policies":
			if actor == "operator-b" {
				w.WriteHeader(http.StatusForbidden)
				fmt.Fprint(w, `{"error":"FORBIDDEN"}`)
				return
			}
			if actor == "operator-a" {
				switch state {
				case 1:
					w.WriteHeader(http.StatusForbidden)
					fmt.Fprint(w, `{"error":"FORBIDDEN"}`)
					return
				case 2:
					w.Header().Set("Cache-Control", "no-store")
					w.Header().Set("Content-Type", "application/json")
					w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
					w.WriteHeader(http.StatusUnauthorized)
					fmt.Fprint(w, `{"error":"UNAUTHORIZED"}`)
					return
				case 3:
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
			}
		case "/v1/operators/me/permissions/operations":
			if actor == "operator-a" {
				w.WriteHeader(http.StatusForbidden)
				fmt.Fprint(w, `{"error":"FORBIDDEN"}`)
				return
			}
		default:
			t.Error("unexpected permission endpoint")
			w.WriteHeader(http.StatusNotFound)
			return
		}
		scope := "platform_policies"
		if r.URL.Path == "/v1/operators/me/permissions/operations" {
			scope = "operations"
		}
		fmt.Fprintf(w, "{\"actorId\":%q,\"permission\":%q}", actor, scope)
	}))
	defer owner.Close()

	client, err := NewIdentitySessionHTTP(owner.URL)
	if err != nil {
		t.Fatal(err)
	}
	check := func(token, actor, scope string, want error) {
		t.Helper()
		before := calls.Load()
		if got := client.RequireOperatorPermission(t.Context(), token, actor, scope); got != want {
			t.Fatalf("%s/%s stage=%d: got %v want %v", actor, scope, stage.Load(), got, want)
		}
		if calls.Load() != before+1 {
			t.Fatal("each admitted read must consult the current owner exactly once")
		}
	}
	check(tokenA, "operator-a", "platform_policies", nil)
	check(tokenA, "operator-a", "operations", ErrForbidden)
	check(tokenB, "operator-b", "operations", nil)
	check(tokenB, "operator-b", "platform_policies", ErrForbidden)
	check(tokenA, "operator-b", "platform_policies", ErrForbidden)
	for _, step := range []struct {
		state int32
		want  error
	}{{1, ErrForbidden}, {2, ErrUnauthorized}, {3, ErrIdentityUnavailable}, {4, nil}} {
		stage.Store(step.state)
		check(tokenA, "operator-a", "platform_policies", step.want)
		check(tokenB, "operator-b", "operations", nil)
	}
}

func TestUnadmittedDSHGrantNeverDispatched(t *testing.T) {
	var calls atomic.Int32
	owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer owner.Close()
	client, err := NewIdentitySessionHTTP(owner.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, scope := range []string{"", "financial_execution", "partners", "marketing", "PLATFORM_POLICIES", "platform_policies/operations", "platform_policies?admin=true", "operations/../platform_policies"} {
		if got := client.RequireOperatorPermission(t.Context(), fixtureBearer(), "operator-a", scope); got != ErrForbidden {
			t.Errorf("scope %q: got %v", scope, got)
		}
	}
	for _, actor := range []string{"operator-a\x00other", "operator-a\x7fother", "operator-a\u0085other", "operator-a\xffother"} {
		if got := client.RequireOperatorPermission(t.Context(), fixtureBearer(), actor, "hr"); got != ErrForbidden {
			t.Errorf("malformed actor %q: got %v", actor, got)
		}
	}
	if calls.Load() != 0 {
		t.Fatalf("invalid local input crossed the owner boundary %d times", calls.Load())
	}
}

func TestCompoundPermissionOwnerEvidence(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		status     int
		want       error
	}{
		{"exact", `{"actorId":"operator-a","permissions":["platform_policies","operations"]}`, 200, nil},
		{"missing", `{"actorId":"operator-a","permissions":["platform_policies"]}`, 200, ErrIdentityUnavailable},
		{"foreign", `{"actorId":"operator-b","permissions":["platform_policies","operations"]}`, 200, ErrForbidden},
		{"reordered", `{"actorId":"operator-a","permissions":["operations","platform_policies"]}`, 200, ErrForbidden},
		{"duplicate", `{"actorId":"operator-a","permissions":["operations","operations"]}`, 200, ErrIdentityUnavailable},
		{"unknown scope", `{"actorId":"operator-a","permissions":["operations","unknown"]}`, 200, ErrIdentityUnavailable},
		{"unknown field", `{"actorId":"operator-a","permissions":["platform_policies","operations"],"extra":true}`, 200, ErrIdentityUnavailable},
		{"denied", `{"error":"FORBIDDEN"}`, 403, ErrForbidden},
		{"revoked", `{"error":"UNAUTHORIZED"}`, 401, ErrUnauthorized},
		{"unavailable", `{"error":"OWNER_UNAVAILABLE"}`, 503, ErrIdentityUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Path != "/v1/operators/me/permission-sets/platform_policies,operations" || r.Method != "GET" || r.Header.Get("Authorization") != "Bearer "+fixtureBearer() {
					t.Error("incorrect compound owner request")
				}
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("Content-Type", "application/json")
				if tc.status == 401 {
					w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
				}
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer owner.Close()
			client, err := NewIdentitySessionHTTP(owner.URL)
			if err != nil {
				t.Fatal(err)
			}
			if got := RequireOperatorPermissions(t.Context(), client, fixtureBearer(), "operator-a", []string{"platform_policies", "operations"}); got != tc.want {
				t.Fatalf("got %v want %v", got, tc.want)
			}
			if calls.Load() != 1 {
				t.Fatal("not exactly one owner request")
			}
			for _, scopes := range [][]string{{"operations", "operations"}, {"operations", "marketing"}, {"operations", "../finance"}} {
				if got := RequireOperatorPermissions(t.Context(), client, fixtureBearer(), "operator-a", scopes); got != ErrForbidden {
					t.Fatalf("invalid scopes admitted: %v", got)
				}
			}
			if calls.Load() != 1 {
				t.Fatal("invalid scopes reached owner")
			}
		})
	}
}

type singleOnlyPermissionProof struct{ calls int }

func (p *singleOnlyPermissionProof) RequireOperatorPermission(_ context.Context, _, _, _ string) error {
	p.calls++
	return nil
}
func TestCompoundPermissionNeverFallsBackToSplitReads(t *testing.T) {
	p := &singleOnlyPermissionProof{}
	if got := RequireOperatorPermissions(t.Context(), p, fixtureBearer(), "operator-a", []string{"platform_policies", "operations"}); got != ErrIdentityUnavailable || p.calls != 0 {
		t.Fatalf("split fallback: %v calls=%d", got, p.calls)
	}
}
