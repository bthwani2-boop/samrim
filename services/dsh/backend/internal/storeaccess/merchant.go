package storeaccess

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

func verifiedMerchantActor(a identityaccess.VerifiedActor, err error) (string, error) {
	if errors.Is(err, identityaccess.ErrIdentityUnavailable) {
		return "", identityaccess.ErrIdentityUnavailable
	}
	if err != nil {
		return "", identityaccess.ErrUnauthorized
	}
	if !identityaccess.ValidActorID(a.Subject) {
		return "", identityaccess.ErrUnauthorized
	}
	if a.Role != identityaccess.MerchantRole {
		return "", identityaccess.ErrForbidden
	}
	return a.Subject, nil
}

// One current Merchant principal resolver shared by Store and Catalog commands.
type MerchantActorResolver func(context.Context) (string, error)

func (resolve MerchantActorResolver) Confirm(ctx context.Context, expected string) error {
	if ctx.Err() != nil {
		return identityaccess.ErrIdentityUnavailable
	}
	actor, err := resolve(ctx)
	if ctx.Err() != nil {
		return identityaccess.ErrIdentityUnavailable
	}
	if errors.Is(err, identityaccess.ErrIdentityUnavailable) {
		return identityaccess.ErrIdentityUnavailable
	}
	if err != nil || actor != expected {
		return identityaccess.ErrUnauthorized
	}
	return nil
}
func NativeMerchantActor(identity identityaccess.Sessions, token string) MerchantActorResolver {
	return func(ctx context.Context) (string, error) {
		if token == "" || strings.TrimSpace(token) != token {
			return "", identityaccess.ErrUnauthorized
		}
		if identity == nil || ctx.Err() != nil {
			return "", identityaccess.ErrIdentityUnavailable
		}
		actor, err := verifiedMerchantActor(identity.ResolveCurrentSession(ctx, token))
		if ctx.Err() != nil {
			return "", identityaccess.ErrIdentityUnavailable
		}
		return actor, err
	}
}
func RequestMerchantActor(identity identityaccess.Sessions, r *http.Request, operation string) (MerchantActorResolver, error) {
	if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
		return nil, identityaccess.ErrForbidden
	}
	if len(r.Header.Values("Origin")) == 0 {
		token, ok := identityaccess.Bearer(r.Header)
		if !ok {
			return nil, identityaccess.ErrUnauthorized
		}
		return NativeMerchantActor(identity, token), nil
	}
	grant, ok := identityaccess.BrowserOwnerGrant(r.Header)
	if !ok {
		return nil, identityaccess.ErrUnauthorized
	}
	verifier, ok := identity.(interface {
		ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
	})
	if !ok {
		return nil, identityaccess.ErrIdentityUnavailable
	}
	return func(ctx context.Context) (string, error) {
		if ctx.Err() != nil {
			return "", identityaccess.ErrIdentityUnavailable
		}
		actor, err := verifiedMerchantActor(verifier.ResolveBrowserOwnerGrant(ctx, grant, operation))
		if ctx.Err() != nil {
			return "", identityaccess.ErrIdentityUnavailable
		}
		return actor, err
	}, nil
}
