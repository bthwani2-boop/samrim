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
	if errors.Is(context.Cause(ctx), errSandboxAuthority) {
		return errSandboxAuthority
	}
	if ctx.Err() != nil {
		return errSandboxUnconfirmed
	}
	// A timer callback can lag the clock at the exact deadline. The
	// admitted expiry, not callback scheduling, decides the outcome.
	if deadline, ok := ctx.Deadline(); ok && !time.Now().Before(deadline) {
		if !before.Expires.IsZero() && !deadline.Before(before.Expires) {
			return errSandboxAuthority
		}
		return errSandboxUnconfirmed
	}
	if !before.Expires.IsZero() && !time.Now().Before(before.Expires) {
		return errSandboxAuthority
	}
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return errSandboxAuthority
	}
	if status == http.StatusOK {
		return nil
	}
	return errSandboxUnconfirmed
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
