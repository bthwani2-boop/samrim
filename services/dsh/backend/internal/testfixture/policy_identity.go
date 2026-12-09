package testfixture

import (
	"context"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type FulfillmentTransportIdentity struct {
	Resolves, Permissions                 int
	SecondActor                           string
	SecondResolveErr, SecondPermissionErr error
}

func (i *FulfillmentTransportIdentity) ResolveCurrentSession(_ context.Context, token string) (identityaccess.VerifiedActor, error) {
	i.Resolves++
	if token != Bearer("verified") {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	if i.Resolves == 2 {
		if i.SecondResolveErr != nil {
			return identityaccess.VerifiedActor{}, i.SecondResolveErr
		}
		if i.SecondActor != "" {
			return identityaccess.VerifiedActor{Subject: i.SecondActor, Role: identityaccess.OperatorRole}, nil
		}
	}
	return identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}, nil
}

func (i *FulfillmentTransportIdentity) RequireOperatorPermission(_ context.Context, token, actor, permission string) error {
	i.Permissions++
	if token != Bearer("verified") || (permission != "platform_policies" && permission != "operations" && permission != "merchant") || (actor != "operator-a" && actor != i.SecondActor) {
		return identityaccess.ErrForbidden
	}
	if i.Resolves == 2 && permission == "platform_policies" {
		return i.SecondPermissionErr
	}
	return nil
}

func (i *FulfillmentTransportIdentity) RequireOperatorPermissions(_ context.Context, token, actor string, scopes []string) error {
	i.Permissions++
	if token != Bearer("verified") || (actor != "operator-a" && actor != i.SecondActor) || len(scopes) != 2 || scopes[0] != "platform_policies" || (scopes[1] != "operations" && scopes[1] != "merchant") {
		return identityaccess.ErrForbidden
	}
	if i.Resolves == 2 {
		return i.SecondPermissionErr
	}
	return nil
}

type PolicyPublicationIdentity struct {
	FulfillmentTransportIdentity
	Withdrawal string
}

func (i *PolicyPublicationIdentity) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	actor, err := i.FulfillmentTransportIdentity.ResolveCurrentSession(ctx, token)
	if err != nil || i.Resolves < 3 {
		return actor, err
	}
	switch i.Withdrawal {
	case "session":
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	case "unavailable":
		return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
	case "actor":
		return identityaccess.VerifiedActor{Subject: "operator-b", Role: identityaccess.OperatorRole}, nil
	}
	return actor, nil
}

func (i *PolicyPublicationIdentity) RequireOperatorPermissions(ctx context.Context, token, actor string, scopes []string) error {
	if i.Resolves >= 3 && i.Withdrawal == "grant" {
		return identityaccess.ErrForbidden
	}
	return i.FulfillmentTransportIdentity.RequireOperatorPermissions(ctx, token, actor, scopes)
}

func (i *PolicyPublicationIdentity) RequireOperatorPermission(ctx context.Context, token, actor, permission string) error {
	if i.Resolves >= 3 && i.Withdrawal == "grant" {
		return identityaccess.ErrForbidden
	}
	return i.FulfillmentTransportIdentity.RequireOperatorPermission(ctx, token, actor, permission)
}
