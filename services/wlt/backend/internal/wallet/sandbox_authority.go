package wallet

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"
)

var (
	errSandboxUnconfirmed  = errors.New("sandbox posting unconfirmed; retry with the same reference and payload")
	errSandboxAuthority    = errors.New("sandbox funding requires a current session for the requested wallet role")
	errSandboxActorChanged = fmt.Errorf("%w: actor changed", errSandboxAuthority)
)

// Preserve the reason that the first admitted lifetime ended. A caller
// deadline or cancellation is not evidence of owner revocation.
func sandboxAuthorityContext(ctx context.Context, actor principal) (context.Context, context.CancelFunc) {
	return context.WithDeadlineCause(ctx, actor.Expires, errSandboxAuthority)
}

func sandboxAuthorityOutcome(ctx context.Context, status int, before principal) error {
	// Cause is one cancellation observation: once non-nil, the first
	// cancellation reason is immutable. Reading Err separately could
	// observe a later cancellation and discard that reason.
	cause := context.Cause(ctx)
	if cause != nil {
		if errors.Is(cause, errSandboxAuthority) {
			return errSandboxAuthority
		}
		return errSandboxUnconfirmed
	}
	// Timer delivery can lag its deadline. Classify the earliest elapsed
	// admitted bound from one clock observation, even before cancellation
	// has been published. A newer owner receipt cannot widen that bound.
	now := time.Now()
	deadline, bounded := ctx.Deadline()
	if bounded && !now.Before(deadline) {
		if !before.Expires.IsZero() && !deadline.Before(before.Expires) {
			return errSandboxAuthority
		}
		return errSandboxUnconfirmed
	}
	if !before.Expires.IsZero() && !now.Before(before.Expires) {
		return errSandboxAuthority
	}
	switch status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return errSandboxAuthority
	case http.StatusOK:
		return nil
	default:
		return errSandboxUnconfirmed
	}
}

// Repeated verification narrows the original authority lifetime. An
// apparently newer session observation may never extend this command.
func confirmSandboxPrincipal(ctx context.Context, identity identityReader, auth string, before principal) (principal, error) {
	ctx, cancel := sandboxAuthorityContext(ctx, before)
	defer cancel()
	if err := sandboxAuthorityOutcome(ctx, http.StatusOK, before); err != nil {
		return principal{}, err
	}
	after, status := identity.readOperation(ctx, auth, before.Role, "")
	if err := sandboxAuthorityOutcome(ctx, status, before); err != nil {
		return principal{}, err
	}
	if before.ActorID != after.ActorID {
		return principal{}, errSandboxActorChanged
	}
	current, status := reconcilePrincipal(ctx, before, after)
	if err := sandboxAuthorityOutcome(ctx, status, before); err != nil {
		return principal{}, err
	}
	return current, nil
}
