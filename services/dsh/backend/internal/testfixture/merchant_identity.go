package testfixture

import (
	"context"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

type ChangingMerchantIdentity struct{ count int }

func (identity *ChangingMerchantIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	identity.count++
	if identity.count > 1 {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, nil
}
func (*ChangingMerchantIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	return identityaccess.ErrForbidden
}
