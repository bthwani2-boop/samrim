package wallet

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"regexp"
)

var sandboxReference = regexp.MustCompile("^[a-z0-9-]{8,64}$")

var (
	errSandboxUnconfirmed  = errors.New("sandbox posting unconfirmed; retry with the same reference and payload")
	errSandboxAuthority    = errors.New("sandbox funding requires a current session for the requested wallet role")
	errSandboxActorChanged = fmt.Errorf("%w: actor changed", errSandboxAuthority)
)

type sandboxFundingKind uint8

const (
	sandboxSyntheticPost sandboxFundingKind = iota + 1
	sandboxProviderPost
	sandboxReverse
)

// A command has exactly one existing isolated owner operation, not an
// arbitrary SQL statement or an independently supplied actor identity.
type sandboxFundingCommand struct {
	kind           sandboxFundingKind
	role           string
	reference      string
	amount         int64
	providerFee    int64
	providerOrigin string
}

// PostSandboxFunding exercises the existing journal through the dedicated
// disposable role. Reuse the exact reference and payload after interruption.
func PostSandboxFunding(ctx context.Context, db *sql.DB, origin, token, role, reference string, amount int64) (string, error) {
	return executeSandboxFunding(ctx, db, origin, token, sandboxFundingCommand{kind: sandboxSyntheticPost, role: role, reference: reference, amount: amount})
}

func ReverseSandboxFunding(ctx context.Context, db *sql.DB, origin, token, role, reference string) (string, error) {
	return executeSandboxFunding(ctx, db, origin, token, sandboxFundingCommand{kind: sandboxReverse, role: role, reference: reference})
}

func (c sandboxFundingCommand) valid() bool {
	if (c.role != "customer" && c.role != "captain") || !sandboxReference.MatchString(c.reference) {
		return false
	}
	switch c.kind {
	case sandboxSyntheticPost:
		return c.amount > 0 && c.providerFee == 0 && c.providerOrigin == ""
	case sandboxProviderPost:
		return c.role == "customer" && c.amount > 0 && c.providerFee == 0 && validLoopbackOwnerOrigin(c.providerOrigin)
	case sandboxReverse:
		return c.amount == 0 && c.providerFee == 0 && c.providerOrigin == ""
	default:
		return false
	}
}

func sandboxAuthorityFailure(status int) error {
	if status == http.StatusUnauthorized || status == http.StatusForbidden {
		return errSandboxAuthority
	}
	return errSandboxUnconfirmed
}

// Repeated verification narrows the original authority lifetime. An
// apparently newer session observation may never extend this command.
func confirmSandboxPrincipal(ctx context.Context, identity identityReader, auth string, before principal) (principal, error) {
	after, status := identity.readRole(ctx, auth, before.Role)
	if status != http.StatusOK {
		return principal{}, sandboxAuthorityFailure(status)
	}
	if before.ActorID != after.ActorID {
		return principal{}, errSandboxActorChanged
	}
	current, status := reconcilePrincipal(ctx, before, after)
	if status != http.StatusOK {
		return principal{}, sandboxAuthorityFailure(status)
	}
	return current, nil
}

// Synthetic writes use the same exact owner catalog as serving operations,
// but must connect as the separate sandbox principal with both commands.
func checkSandboxDatabase(ctx context.Context, tx *sql.Tx) error {
	var safe bool
	if err := tx.QueryRowContext(ctx, sandboxAdmissionSQL).Scan(&safe); err != nil || !safe || ctx.Err() != nil {
		return errors.New("sandbox funding database role is not admitted")
	}
	return nil
}

func (c sandboxFundingCommand) apply(ctx context.Context, tx *sql.Tx, actor string) (string, error) {
	var state string
	var err error
	switch c.kind {
	case sandboxSyntheticPost, sandboxProviderPost:
		err = tx.QueryRowContext(ctx, "SELECT wlt.post_sandbox_wallet_funding($1, $2, $3, $4, $5)", c.reference, actor, c.amount, c.providerFee, c.role).Scan(&state)
	case sandboxReverse:
		err = tx.QueryRowContext(ctx, "SELECT wlt.reverse_sandbox_wallet_funding($1, $2, $3)", c.reference, actor, c.role).Scan(&state)
	default:
		return "", errSandboxUnconfirmed
	}
	if err != nil {
		return "", errSandboxUnconfirmed
	}
	return state, nil
}

// Admit the exact outcome for the specific operation. A denial is not a
// committed receipt; unexpected owner evidence remains unconfirmed.
func (c sandboxFundingCommand) admitOutcome(state string) error {
	if state == "REPLAYED" {
		return nil
	}
	switch c.kind {
	case sandboxSyntheticPost, sandboxProviderPost:
		switch state {
		case "POSTED":
			return nil
		case "CONFLICT":
			return errors.New("sandbox reference conflicts with an existing posting")
		}
	case sandboxReverse:
		switch state {
		case "REVERSED":
			return nil
		case "UNAVAILABLE":
			return errors.New("original sandbox funding unavailable for this wallet role")
		}
	}
	return errSandboxUnconfirmed
}

// All three existing commands share the authority and transaction boundary.
// No receipt (including conflict or unavailable) may escape stale authority.
// After COMMIT, losing authority or delivery never recasts a durable effect
// as a definite rejection: reconcile the same reference.
func executeSandboxFunding(ctx context.Context, db *sql.DB, origin, token string, command sandboxFundingCommand) (string, error) {
	auth := "Bearer " + token
	if !command.valid() || !validBearer(auth) {
		return "", errors.New("invalid sandbox funding input")
	}
	identity, err := newIdentityReader(origin, false)
	if err != nil {
		return "", err
	}
	actor, status := identity.readRole(ctx, auth, command.role)
	if status != http.StatusOK {
		return "", sandboxAuthorityFailure(status)
	}

	if command.kind == sandboxProviderPost {
		fee, evidenceErr := verifySandboxProviderEvidence(ctx, command.providerOrigin, command.reference, actor.ActorID, command.amount)
		current, err := confirmSandboxPrincipal(ctx, identity, auth, actor)
		if errors.Is(err, errSandboxActorChanged) {
			return "", fmt.Errorf("sandbox funding provider actor changed: %w", err)
		}
		if err != nil {
			return "", err
		}
		if evidenceErr != nil {
			return "", evidenceErr
		}
		command.providerFee = fee
		actor = current
	}
	if db == nil {
		return "", errSandboxUnconfirmed
	}
	ctx, cancelExpiry := context.WithDeadline(ctx, actor.Expires)
	defer cancelExpiry()
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return "", errSandboxUnconfirmed
	}
	defer tx.Rollback()
	if err := checkSandboxDatabase(ctx, tx); err != nil {
		return "", err
	}
	state, err := command.apply(ctx, tx, actor.ActorID)
	if err != nil {
		return "", err
	}
	current, err := confirmSandboxPrincipal(ctx, identity, auth, actor)
	if err != nil {
		return "", err
	}
	if err := command.admitOutcome(state); err != nil {
		return "", err
	}
	// Identity verification can outlive the initial ACL observation. Recheck
	// the actual owner catalog before any durable synthetic financial effect.
	if err := commitFinancialTransaction(ctx, current,
		func(ctx context.Context) error { return checkSandboxDatabase(ctx, tx) },
		func() error {
			if err := tx.Commit(); err != nil {
				return errSandboxUnconfirmed
			}
			return nil
		}); err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return "", errSandboxUnconfirmed
		}
		return "", err
	}
	if _, err := confirmSandboxPrincipal(ctx, identity, auth, current); err != nil {
		return "", errSandboxUnconfirmed
	}
	return state, nil
}
