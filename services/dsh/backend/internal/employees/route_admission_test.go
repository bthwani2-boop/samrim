package employees

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type employeeRouteIdentity struct{ calls int }

func (i *employeeRouteIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.calls++
	return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
}
func (i *employeeRouteIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	i.calls++
	return identityaccess.ErrUnauthorized
}

func TestEmployeeRouteAdmissionBeforeIdentity(t *testing.T) {
	const id = "00000000-0000-4000-8000-000000000001"
	for _, root := range []string{"/v1/operators/employees", "/v1/stores/store-a/employees"} {
		for _, route := range []struct{ method, suffix, allow string }{
			{"GET", "", "GET, POST"},
			{"GET", "/" + id, "GET, PATCH"},
			{"GET", "/" + id + "/registration-audit", "GET"},
			{"GET", "/" + id + "/profile-changes", "GET"},
			{"PATCH", "/" + id, "GET, PATCH"},
			{"POST", "", "GET, POST"},
		} {
			t.Run(route.method+root+route.suffix, func(t *testing.T) {
				identity := &employeeRouteIdentity{}
				mux := http.NewServeMux()
				mountEmployeeRoutes(mux, nil, "dsh_test_employee_routes", identity)
				target := root + route.suffix
				for _, tc := range []struct {
					method, path string
					want         int
					allow        string
				}{
					{route.method, strings.Replace(target, "/v1/", "/%761/", 1), 400, ""},
					{route.method, target, 401, ""},
				} {
					before := identity.calls
					r := httptest.NewRequest(tc.method, tc.path, nil)
					r.Header.Set("Authorization", "Bearer "+employeeTestBearer("route-credential"))
					w := httptest.NewRecorder()
					mux.ServeHTTP(w, r)
					wantCalls := 0
					if tc.want == 401 {
						wantCalls = 1
					}
					if w.Code != tc.want || identity.calls-before != wantCalls {
						t.Errorf("%s status=%d want=%d calls=%d want=%d", tc.path, w.Code, tc.want, identity.calls-before, wantCalls)
					}
				}
				if route.method == "GET" {
					before := identity.calls
					r := httptest.NewRequest("HEAD", target, nil)
					r.Header.Set("Authorization", "Bearer "+employeeTestBearer("route-credential"))
					w := httptest.NewRecorder()
					mux.ServeHTTP(w, r)
					if w.Code != 405 || w.Header().Get("Allow") != route.allow || identity.calls != before {
						t.Errorf("HEAD status=%d Allow=%q calls=%d", w.Code, w.Header().Get("Allow"), identity.calls-before)
					}
				}
			})
		}
	}
}
