package captainstanding

import (
	"encoding/base64"
	"fmt"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestIdentityAdapterDomainBoundary(t *testing.T) {
	token := base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	const actorID = "actor-17"
	type decision struct {
		name, path, body, role string
		status                 int
		want                   error
	}
	expires := time.Now().Add(time.Hour).UTC().Format(time.RFC3339Nano)
	const session = "/v1/sessions/current"
	const operations = "/v1/operators/me/permissions/operations"
	var cases []decision
	for _, role := range []string{"customer", "merchant", "captain", "operator"} {
		cases = append(cases, decision{name: role, path: session, body: fmt.Sprintf(`{"actorId":%q,"role":%q,"sessionExpiresAt":%q}`, actorID, role, expires), role: role, status: 200})
	}
	cases = append(cases,
		decision{name: "session rejected", path: session, status: 401, body: `{"error":"UNAUTHORIZED"}`, want: ErrUnauthorized},
		decision{name: "session forbidden upstream", path: session, status: 403, want: ErrOwnerUnavailable},
		decision{name: "session unavailable", path: session, status: 503, want: ErrOwnerUnavailable},
		decision{name: "operations granted", path: operations, status: 200, body: `{"actorId":"actor-17","permission":"operations"}`},
		decision{name: "foreign grant", path: operations, status: 200, body: `{"actorId":"actor-18","permission":"operations"}`, want: ErrForbidden},
		decision{name: "wrong scope", path: operations, status: 200, body: `{"actorId":"actor-17","permission":"finance"}`, want: ErrForbidden},
		decision{name: "grant rejected", path: operations, status: 401, body: `{"error":"UNAUTHORIZED"}`, want: ErrUnauthorized},
		decision{name: "grant forbidden", path: operations, status: 403, body: `{"error":"FORBIDDEN"}`, want: ErrForbidden},
		decision{name: "grant unavailable", path: operations, status: 503, want: ErrOwnerUnavailable},
	)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			owner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.URL.Path != tc.path || r.Header.Get("Authorization") != "Bearer "+token {
					t.Error("adapter did not bind the canonical Identity decision request")
					w.WriteHeader(http.StatusBadRequest)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Cache-Control", "no-store")
				if tc.status == 401 {
					w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
				}
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer owner.Close()
			client, err := identityaccess.NewIdentitySessionHTTP(owner.URL)
			if err != nil {
				t.Fatal(err)
			}
			adapter, err := NewIdentityAdapter(client)
			if err != nil {
				t.Fatal(err)
			}
			if tc.path == operations {
				if got := adapter.RequireOperations(t.Context(), token, actorID); got != tc.want {
					t.Fatalf("permission error=%v want=%v", got, tc.want)
				}
				return
			}
			got, err := adapter.Resolve(t.Context(), token)
			want := Actor{}
			if tc.want == nil {
				want = Actor{ID: actorID, Role: tc.role}
			}
			if got != want || err != tc.want {
				t.Fatalf("actor=%+v error=%v want actor=%+v error=%v", got, err, want, tc.want)
			}
		})
	}
}

func TestIdentityAdapterUnavailableDependency(t *testing.T) {
	if adapter, err := NewIdentityAdapter(nil); adapter != nil || err != ErrOwnerUnavailable {
		t.Fatalf("missing shared client admitted: %v %v", adapter, err)
	}
	for _, adapter := range []*IdentityAdapter{nil, {}} {
		if actor, err := adapter.Resolve(t.Context(), ""); actor != (Actor{}) || err != ErrOwnerUnavailable {
			t.Fatalf("unavailable dependency resolved: %+v %v", actor, err)
		}
		if err := adapter.RequireOperations(t.Context(), "", "actor-17"); err != ErrOwnerUnavailable {
			t.Fatalf("unavailable dependency granted: %v", err)
		}
	}
}
