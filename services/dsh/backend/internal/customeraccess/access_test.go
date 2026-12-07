package customeraccess

import (
	"context"
	"database/sql"
	"errors"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type completionIdentity struct {
	before, after string
	calls         int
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
