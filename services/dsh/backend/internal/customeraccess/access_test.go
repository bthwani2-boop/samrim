package customeraccess

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type completionIdentity struct {
	before, after string
	calls         int
	onResolve     func(int)
}

func (i *completionIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	return i.resolve()
}
func (i *completionIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
	if token != "fixture-token" || operation != "fixture-operation" {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return i.resolve()
}
func (i *completionIdentity) resolve() (identityaccess.VerifiedActor, error) {
	i.calls++
	if i.onResolve != nil {
		i.onResolve(i.calls)
	}
	state := i.before
	if i.calls > 1 {
		state = i.after
	}
	switch state {
	case "unavailable":
		return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
	case "withdrawn":
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	case "foreign":
		return identityaccess.VerifiedActor{Subject: "customer-b", Role: identityaccess.CustomerRole}, nil
	case "wrong-role":
		return identityaccess.VerifiedActor{Subject: "customer-a", Role: identityaccess.MerchantRole}, nil
	default:
		return identityaccess.VerifiedActor{Subject: "customer-a", Role: identityaccess.CustomerRole}, nil
	}
}
func TestCompleteWriteAuthorityAndUnknownOutcome(t *testing.T) {
	for _, grant := range []bool{false, true} {
		for _, tc := range []struct {
			name, before, after    string
			lostCommit             bool
			status, calls, commits int
			code                   string
		}{
			{"current", "current", "current", false, 200, 2, 1, ""},
			{"withdrawn-before", "withdrawn", "current", false, 401, 1, 0, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
			{"foreign-before", "foreign", "current", false, 401, 1, 0, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
			{"role-before", "wrong-role", "current", false, 403, 1, 0, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
			{"unavailable-before", "unavailable", "current", false, 503, 1, 0, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
			{"withdrawn-after", "current", "withdrawn", false, 503, 2, 1, "OPERATION_RESULT_UNKNOWN"},
			{"foreign-after", "current", "foreign", false, 503, 2, 1, "OPERATION_RESULT_UNKNOWN"},
			{"role-after", "current", "wrong-role", false, 503, 2, 1, "OPERATION_RESULT_UNKNOWN"},
			{"unavailable-after", "current", "unavailable", false, 503, 2, 1, "OPERATION_RESULT_UNKNOWN"},
			{"lost-ack", "current", "current", true, 503, 1, 1, "OPERATION_RESULT_UNKNOWN"},
		} {
			name := "native/"
			if grant {
				name = "grant/"
			}
			t.Run(name+tc.name, func(t *testing.T) {
				owner := &completionIdentity{before: tc.before, after: tc.after}
				scope, err := New(&sql.DB{}, "dsh_test_completion", owner)
				if err != nil {
					t.Fatal(err)
				}
				ctx := t.Context()
				if grant {
					ctx = context.WithValue(ctx, browserCustomerContext{}, browserCustomerCredential{"fixture-operation", "fixture-token"})
				}
				commits := 0
				status, code := scope.CompleteWrite(ctx, "fixture-token", "customer-a", func() error {
					commits++
					if tc.lostCommit {
						return errors.New("lost acknowledgement")
					}
					return nil
				})
				if status != tc.status || code != tc.code || owner.calls != tc.calls || commits != tc.commits {
					t.Fatalf("status=%d code=%s calls=%d commits=%d", status, code, owner.calls, commits)
				}
			})
		}
	}
}

func TestCustomerAuthorityLifetime(t *testing.T) {
	for _, browser := range []bool{false, true} {
		transport := "native"
		if browser {
			transport = "browser"
		}
		for _, tc := range []struct {
			name     string
			cancelAt string
			calls    int
		}{
			{"pre-cancel", "before", 0},
			{"expired", "deadline", 0},
			{"canceled-resolution", "resolve", 1},
			{"live", "", 1},
		} {
			t.Run(transport+"/"+tc.name, func(t *testing.T) {
				for _, decision := range []bool{false, true} {
					ctx, cancel := context.WithCancel(t.Context())
					if tc.cancelAt == "deadline" {
						cancel()
						ctx, cancel = context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
					}
					owner := &completionIdentity{onResolve: func(int) {
						if tc.cancelAt == "resolve" {
							cancel()
						}
					}}
					scope, err := New(&sql.DB{}, "dsh_test_completion", owner)
					if err != nil {
						cancel()
						t.Fatal(err)
					}
					if browser {
						ctx = context.WithValue(ctx, browserCustomerContext{}, browserCustomerCredential{"fixture-operation", "fixture-token"})
					}
					if tc.cancelAt == "before" {
						cancel()
					}
					want := http.StatusServiceUnavailable
					if tc.cancelAt == "" {
						want = http.StatusOK
					}
					if decision {
						w := httptest.NewRecorder()
						scope.RejectDecision(w, ctx, "fixture-token", "customer-a", http.StatusConflict, "PRIVATE_CONFLICT")
						expected := want
						body := "{\"error\":\"UNAUTHORIZED_OR_OWNER_UNAVAILABLE\"}"
						if want == 200 {
							expected = http.StatusConflict
							body = "{\"error\":\"PRIVATE_CONFLICT\"}"
						}
						if w.Code != expected || w.Body.String() != body+"\n" || w.Header().Get("Cache-Control") != "no-store" {
							t.Errorf("private decision status=%d body=%s", w.Code, w.Body.String())
						}
					} else {
						actor, status := scope.Actor(ctx, "fixture-token")
						expected := ""
						if want == 200 {
							expected = "customer-a"
						}
						if actor != expected || status != want {
							t.Errorf("authority actor=%q status=%d expected=%q/%d", actor, status, expected, want)
						}
					}
					if owner.calls != tc.calls {
						t.Errorf("resolver dispatches=%d expected=%d", owner.calls, tc.calls)
					}
					cancel()
				}
			})
		}
		for _, tc := range []struct {
			name           string
			cancelAt       string
			calls, commits int
			code           string
		}{
			{"before-write", "before", 0, 0, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
			{"during-precommit-resolution", "precommit", 1, 0, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
			{"during-commit", "commit", 1, 1, "OPERATION_RESULT_UNKNOWN"},
			{"during-postcommit-resolution", "postcommit", 2, 1, "OPERATION_RESULT_UNKNOWN"},
		} {
			t.Run(transport+"/"+tc.name, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				owner := &completionIdentity{onResolve: func(call int) {
					if (call == 1 && tc.cancelAt == "precommit") || (call == 2 && tc.cancelAt == "postcommit") {
						cancel()
					}
				}}
				scope, err := New(&sql.DB{}, "dsh_test_completion", owner)
				if err != nil {
					t.Fatal(err)
				}
				if browser {
					ctx = context.WithValue(ctx, browserCustomerContext{}, browserCustomerCredential{"fixture-operation", "fixture-token"})
				}
				if tc.cancelAt == "before" {
					cancel()
				}
				commits := 0
				status, code := scope.CompleteWrite(ctx, "fixture-token", "customer-a", func() error {
					commits++
					if tc.cancelAt == "commit" {
						cancel()
					}
					return nil
				})
				if status != 503 || code != tc.code || owner.calls != tc.calls || commits != tc.commits {
					t.Fatalf("status=%d code=%s calls=%d commits=%d", status, code, owner.calls, commits)
				}
			})
		}
	}
}

func TestCustomerBrowserGrantCannotFallBackToNative(t *testing.T) {
	owner := &completionIdentity{}
	scope, err := New(&sql.DB{}, "dsh_test_completion", owner)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.WithValue(t.Context(), browserCustomerContext{}, browserCustomerCredential{"fixture-operation", "fixture-token"})
	actor, status := scope.Actor(ctx, "different-token")
	if actor != "" || status != http.StatusUnauthorized || owner.calls != 0 {
		t.Fatalf("mismatched grant escaped into native authority: actor=%q status=%d calls=%d", actor, status, owner.calls)
	}
}
