package storeaccess

import (
	"context"
	"errors"
	"net/http/httptest"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type testIdentity struct {
	actor  identityaccess.VerifiedActor
	err    error
	calls  int
	cancel func()
}

func (i *testIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if i.cancel != nil {
		i.cancel()
	}
	return i.actor, i.err
}
func (i *testIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	return identityaccess.ErrForbidden
}
func TestMerchantResolverCurrentAuthority(t *testing.T) {
	for _, tc := range []struct {
		name, token, actor string
		role               identityaccess.ActorRole
		err, want          error
		calls              int
	}{
		{"empty", "", "merchant-a", identityaccess.MerchantRole, nil, identityaccess.ErrUnauthorized, 0},
		{"foreign-role", "token", "merchant-a", identityaccess.OperatorRole, nil, identityaccess.ErrForbidden, 1},
		{"invalid-actor", "token", "", identityaccess.MerchantRole, nil, identityaccess.ErrUnauthorized, 1},
		{"unavailable", "token", "", identityaccess.MerchantRole, identityaccess.ErrIdentityUnavailable, identityaccess.ErrIdentityUnavailable, 1},
		{"current", "token", "merchant-a", identityaccess.MerchantRole, nil, nil, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i := &testIdentity{actor: identityaccess.VerifiedActor{Subject: tc.actor, Role: tc.role}, err: tc.err}
			actor, err := NativeMerchantActor(i, tc.token)(t.Context())
			if !errors.Is(err, tc.want) || i.calls != tc.calls || (err == nil && actor != tc.actor) {
				t.Fatalf("%q %v calls=%d", actor, err, i.calls)
			}
		})
	}
	ctx, cancel := context.WithCancel(t.Context())
	i := &testIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, cancel: cancel}
	if _, err := NativeMerchantActor(i, "token")(ctx); !errors.Is(err, identityaccess.ErrIdentityUnavailable) {
		t.Fatal(err)
	}
	i.cancel = nil
	if err := NativeMerchantActor(i, "token").Confirm(t.Context(), "merchant-b"); !errors.Is(err, identityaccess.ErrUnauthorized) {
		t.Fatal(err)
	}
	req := httptest.NewRequest("GET", "/v1/stores/store-a/catalog", nil)
	req.Header.Set("Cookie", "foreign=1")
	before := i.calls
	if _, err := RequestMerchantActor(i, req, "listCurrentMerchantStoreCatalog"); !errors.Is(err, identityaccess.ErrForbidden) || i.calls != before {
		t.Fatal(err)
	}
}
