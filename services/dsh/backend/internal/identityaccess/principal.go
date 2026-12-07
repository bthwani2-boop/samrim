package identityaccess

import (
	"context"
	"errors"
)

// Shared, owner-verified session results for DSH consumers. The Identity
// service remains the sole authority for principals and effective permissions.
var (
	ErrUnauthorized        = errors.New("UNAUTHENTICATED")
	ErrIdentityUnavailable = errors.New("IDENTITY_OWNER_UNAVAILABLE")
	ErrForbidden           = errors.New("FORBIDDEN")
	ErrInvalidOrigin       = errors.New("INVALID_IDENTITY_ORIGIN")
)

type ActorRole string

const (
	MerchantRole ActorRole = "MERCHANT"
	OperatorRole ActorRole = "OPERATOR"
	CustomerRole ActorRole = "CUSTOMER"
	CaptainRole  ActorRole = "CAPTAIN"
)

type VerifiedActor struct {
	Subject string
	Role    ActorRole
}

// PermissionSetReader obtains one authoritative decision for the full set.
type PermissionSetReader interface {
	RequireOperatorPermissions(context.Context, string, string, []string) error
}

func RequireOperatorPermissions(ctx context.Context, identity any, token, actor string, permissions []string) error {
	if len(permissions) == 0 {
		return ErrForbidden
	}
	if len(permissions) == 1 {
		reader, ok := identity.(interface {
			RequireOperatorPermission(context.Context, string, string, string) error
		})
		if !ok {
			return ErrIdentityUnavailable
		}
		return reader.RequireOperatorPermission(ctx, token, actor, permissions[0])
	}
	reader, ok := identity.(PermissionSetReader)
	if !ok {
		return ErrIdentityUnavailable
	}
	return reader.RequireOperatorPermissions(ctx, token, actor, permissions)
}

type Sessions interface {
	// ResolveCurrentSession must contact Identity's current authoritative session
	// state, never decode an unverified client-supplied actor header.
	ResolveCurrentSession(context.Context, string) (VerifiedActor, error)
	RequireOperatorPermission(context.Context, string, string, string) error
}
