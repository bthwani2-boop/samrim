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
	errSandboxAuthority    = errors.New("sandbox funding requires a current Customer session")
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
	reference      string
	amount         int64
	providerOrigin string
}

// PostSandboxFunding exercises the existing journal through the dedicated
// disposable role. Reuse the exact reference and payload after interruption.
func PostSandboxFunding(ctx context.Context, db *sql.DB, origin, token, reference string, amount int64) (string, error) {
	return executeSandboxFunding(ctx, db, origin, token, sandboxFundingCommand{kind: sandboxSyntheticPost, reference: reference, amount: amount})
}

func ReverseSandboxFunding(ctx context.Context, db *sql.DB, origin, token, reference string) (string, error) {
	return executeSandboxFunding(ctx, db, origin, token, sandboxFundingCommand{kind: sandboxReverse, reference: reference})
}

func (c sandboxFundingCommand) valid() bool {
	if !sandboxReference.MatchString(c.reference) {
		return false
	}
	switch c.kind {
	case sandboxSyntheticPost:
		return c.amount > 0 && c.providerOrigin == ""
	case sandboxProviderPost:
		return c.amount > 0 && validLoopbackOwnerOrigin(c.providerOrigin)
	case sandboxReverse:
		return c.amount == 0 && c.providerOrigin == ""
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
	after, status := identity.read(ctx, auth)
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

// Verify the actual transaction principal, not just the connection URL. This
// does not grant privileges or authorize any new financial operation.
func checkSandboxDatabase(ctx context.Context, tx *sql.Tx) error {
	var safe bool
	err := tx.QueryRowContext(ctx, `SELECT current_database() = 'bthwani_wlt_dev'
		AND current_user = 'bthwani_wlt_sandbox' AND session_user = current_user
		AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
		AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member = sandbox.oid)
		AND NOT has_database_privilege(current_database(), 'CREATE')
		AND has_schema_privilege('wlt', 'USAGE')
		AND NOT has_schema_privilege('wlt', 'CREATE,USAGE WITH GRANT OPTION')
		AND has_function_privilege('wlt.post_sandbox_customer_funding(text,text,bigint)'::regprocedure, 'EXECUTE')
		AND has_function_privilege('wlt.reverse_sandbox_customer_funding(text,text)'::regprocedure, 'EXECUTE')
		AND NOT EXISTS (
			SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
			WHERE n.nspname='wlt'
			AND (p.proowner=sandbox.oid OR has_function_privilege(p.oid,'EXECUTE WITH GRANT OPTION')
				OR (p.prorettype NOT IN ('pg_catalog.trigger'::regtype,'pg_catalog.event_trigger'::regtype)
					AND p.oid NOT IN ('wlt.post_sandbox_customer_funding(text,text,bigint)'::regprocedure,
					'wlt.reverse_sandbox_customer_funding(text,text)'::regprocedure)
					AND has_function_privilege(p.oid,'EXECUTE')))
		)
		AND NOT EXISTS (
			SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
			WHERE n.nspname='wlt' AND c.relkind IN ('r','p','v','m','f')
			AND (c.relowner=sandbox.oid
				OR has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
				OR has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
		)
		FROM pg_roles sandbox WHERE rolname=current_user`).Scan(&safe)
	if err != nil || !safe {
		return errors.New("sandbox funding database role is not admitted")
	}
	return nil
}

func (c sandboxFundingCommand) apply(ctx context.Context, tx *sql.Tx, actor string) (string, error) {
	var state string
	var err error
	switch c.kind {
	case sandboxSyntheticPost, sandboxProviderPost:
		err = tx.QueryRowContext(ctx, "SELECT wlt.post_sandbox_customer_funding($1, $2, $3)", c.reference, actor, c.amount).Scan(&state)
	case sandboxReverse:
		err = tx.QueryRowContext(ctx, "SELECT wlt.reverse_sandbox_customer_funding($1, $2)", c.reference, actor).Scan(&state)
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
			return errors.New("original sandbox funding unavailable for this Customer")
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
	actor, status := identity.read(ctx, auth)
	if status != http.StatusOK {
		return "", sandboxAuthorityFailure(status)
	}

	if command.kind == sandboxProviderPost {
		evidenceErr := verifySandboxProviderEvidence(ctx, command.providerOrigin, command.reference, actor.ActorID, command.amount)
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
		actor = current
	}
	if db == nil {
		return "", errSandboxUnconfirmed
	}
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
	if err := tx.Commit(); err != nil {
		return "", errSandboxUnconfirmed
	}
	if _, err := confirmSandboxPrincipal(ctx, identity, auth, current); err != nil {
		return "", errSandboxUnconfirmed
	}
	return state, nil
}
