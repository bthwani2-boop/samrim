package storeavailability

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

func resolveNativeMerchantActor(ctx context.Context, identity IdentitySessions, token string) (string, error) {
	if token == "" || strings.TrimSpace(token) != token {
		return "", ErrUnauthorized
	}
	return verifiedMerchantActor(identity.ResolveCurrentSession(ctx, token))
}
func verifiedMerchantActor(a VerifiedActor, err error) (string, error) {
	if errors.Is(err, ErrIdentityUnavailable) {
		return "", ErrIdentityUnavailable
	}
	if err != nil {
		return "", ErrUnauthorized
	}
	if !identityaccess.ValidActorID(a.Subject) {
		return "", ErrUnauthorized
	}
	if a.Role != MerchantRole {
		return "", ErrForbidden
	}
	return a.Subject, nil
}

// One current Merchant principal resolver shared by Store and Catalog commands.
type merchantActorResolver func(context.Context) (string, error)

func (resolve merchantActorResolver) confirm(ctx context.Context, expected string) error {
	actor, err := resolve(ctx)
	if errors.Is(err, ErrIdentityUnavailable) {
		return ErrIdentityUnavailable
	}
	if err != nil || actor != expected {
		return ErrUnauthorized
	}
	return nil
}
func nativeMerchantActor(identity IdentitySessions, token string) merchantActorResolver {
	return func(ctx context.Context) (string, error) { return resolveNativeMerchantActor(ctx, identity, token) }
}
func requestMerchantActor(identity IdentitySessions, r *http.Request, operation string) (merchantActorResolver, error) {
	if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
		return nil, ErrForbidden
	}
	if len(r.Header.Values("Origin")) == 0 {
		token, ok := identityaccess.Bearer(r.Header)
		if !ok {
			return nil, ErrUnauthorized
		}
		return nativeMerchantActor(identity, token), nil
	}
	grant, ok := identityaccess.BrowserOwnerGrant(r.Header)
	if !ok {
		return nil, ErrUnauthorized
	}
	verifier, ok := identity.(interface {
		ResolveBrowserOwnerGrant(context.Context, string, string) (VerifiedActor, error)
	})
	if !ok {
		return nil, ErrIdentityUnavailable
	}
	return func(ctx context.Context) (string, error) {
		return verifiedMerchantActor(verifier.ResolveBrowserOwnerGrant(ctx, grant, operation))
	}, nil
}
