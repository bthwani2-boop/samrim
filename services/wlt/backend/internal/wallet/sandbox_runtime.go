package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
)

func optionalStanding(version int64) any {
	if version == 0 {
		return nil
	}
	return version
}

// Synthetic writes use the same exact owner catalog as serving operations,
// but must connect as the separate sandbox principal with its exact commands.
func checkSandboxDatabase(ctx context.Context, tx *sql.Tx) error {
	var safe bool
	if err := tx.QueryRowContext(ctx, sandboxAdmissionSQL).Scan(&safe); err != nil || !safe || ctx.Err() != nil {
		return errors.New("sandbox funding database role is not admitted")
	}
	return nil
}

type sandboxCommand interface {
	apply(context.Context, *sql.Tx, string) (string, error)
	admitOutcome(string) error
	confirm(context.Context, identityReader, string, principal) (principal, error)
}

// Preparation, posting, relationship decisions, reversal and historical readback
// share the authority/catalog/transaction boundary. Every phase narrows the original expiry. After commit any lost
// observation is uncertain; reconciliation retains the original intent.
func runSandboxTransaction(ctx context.Context, db *sql.DB, identity identityReader, auth string, actor principal, command sandboxCommand, readOnly bool) (string, principal, error) {
	ctx, cancelExpiry := sandboxAuthorityContext(ctx, actor)
	defer cancelExpiry()
	if err := sandboxAuthorityOutcome(ctx, http.StatusOK, actor); err != nil {
		return "", principal{}, err
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted, ReadOnly: readOnly})
	if err != nil {
		return "", principal{}, sandboxAuthorityOutcome(ctx, http.StatusServiceUnavailable, actor)
	}
	defer tx.Rollback()
	if err := checkSandboxDatabase(ctx, tx); err != nil {
		if authorityErr := sandboxAuthorityOutcome(ctx, http.StatusOK, actor); authorityErr != nil {
			return "", principal{}, authorityErr
		}
		return "", principal{}, err
	}
	state, err := command.apply(ctx, tx, actor.ActorID)
	if err != nil {
		if authorityErr := sandboxAuthorityOutcome(ctx, http.StatusOK, actor); authorityErr != nil {
			return "", principal{}, authorityErr
		}
		return "", principal{}, err
	}
	current, err := command.confirm(ctx, identity, auth, actor)
	if err != nil {
		return "", principal{}, err
	}
	if err := sandboxAuthorityOutcome(ctx, http.StatusOK, current); err != nil {
		return "", principal{}, err
	}
	if err := command.admitOutcome(state); err != nil {
		return "", principal{}, err
	}
	if err := commitFinancialTransaction(ctx, current,
		func(ctx context.Context) error { return checkSandboxDatabase(ctx, tx) },
		func() error {
			if err := tx.Commit(); err != nil {
				return errSandboxUnconfirmed
			}
			return nil
		}); err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			return "", principal{}, errSandboxUnconfirmed
		}
		return "", principal{}, err
	}
	confirmed, err := command.confirm(ctx, identity, auth, current)
	if err != nil {
		return "", principal{}, errSandboxUnconfirmed
	}
	return state, confirmed, nil
}
