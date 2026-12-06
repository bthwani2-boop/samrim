package wallet

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
)

var sandboxReference = regexp.MustCompile("^[a-z0-9-]{8,64}$")

type sandboxFundingKind uint8

const (
	sandboxSyntheticPost sandboxFundingKind = iota + 1
	sandboxProviderPost
	sandboxReverse
	sandboxProviderPrepare // Internal transaction stage, never an external command.
	sandboxStatus
)

// A command has exactly one existing isolated owner operation, not an
// arbitrary SQL statement or an independently supplied actor identity.
type sandboxFundingCommand struct {
	kind            sandboxFundingKind
	role            string
	reference       string
	amount          int64
	providerFee     int64
	evidenceKind    string
	providerOrigin  string
	dshOrigin       string
	standingVersion int64
}

// PostSandboxFunding exercises the existing journal through the dedicated
// disposable role. Reuse the exact reference and payload after interruption.
func PostSandboxFunding(ctx context.Context, db *sql.DB, origin, token, role, reference string, amount int64) (string, error) {
	return executeSandboxFunding(ctx, db, origin, token, sandboxFundingCommand{kind: sandboxSyntheticPost, role: role, reference: reference, amount: amount})
}

func ReverseSandboxFunding(ctx context.Context, db *sql.DB, origin, token, role, reference string) (string, error) {
	return executeSandboxFunding(ctx, db, origin, token, sandboxFundingCommand{kind: sandboxReverse, role: role, reference: reference})
}

// ReadSandboxFundingStatus reads the historical effect of the exact original intent.
// It never contacts the provider or acquires authority to post new money.
func ReadSandboxFundingStatus(ctx context.Context, db *sql.DB, origin, token, role, reference string, amount int64, evidenceKind string) (string, error) {
	return executeSandboxFunding(ctx, db, origin, token, sandboxFundingCommand{kind: sandboxStatus, role: role, reference: reference, amount: amount, evidenceKind: evidenceKind})
}

func (c sandboxFundingCommand) valid() bool {
	if (c.role != "customer" && c.role != "captain") || !sandboxReference.MatchString(c.reference) {
		return false
	}
	switch c.kind {
	case sandboxSyntheticPost:
		return c.amount > 0 && c.providerFee == 0 && c.providerOrigin == ""
	case sandboxProviderPost:
		return c.amount > 0 && c.providerFee == 0 && validLoopbackOwnerOrigin(c.providerOrigin) &&
			((c.role == "customer" && c.dshOrigin == "") || (c.role == "captain" && validLoopbackOwnerOrigin(c.dshOrigin)))
	case sandboxStatus:
		return c.amount > 0 && c.providerFee == 0 && c.providerOrigin == "" && (c.evidenceKind == "SYNTHETIC" || c.evidenceKind == "PROVIDER")
	case sandboxReverse:
		return c.amount == 0 && c.providerFee == 0 && c.providerOrigin == ""
	default:
		return false
	}
}

func (c sandboxFundingCommand) apply(ctx context.Context, tx *sql.Tx, actor string) (string, error) {
	var state string
	var err error
	if c.kind == sandboxStatus {
		err = tx.QueryRowContext(ctx, "SELECT wlt.read_sandbox_funding_status($1,$2,$3,$4,$5)", c.reference, actor, c.amount, c.role, c.evidenceKind).Scan(&state)
	} else if c.kind == sandboxReverse {
		err = tx.QueryRowContext(ctx, "SELECT wlt.reverse_sandbox_wallet_funding($1, $2, $3)", c.reference, actor, c.role).Scan(&state)
	} else {
		action := ""
		switch c.kind {
		case sandboxSyntheticPost:
			action = "POST_SYNTHETIC"
		case sandboxProviderPrepare:
			action = "PREPARE_PROVIDER"
		case sandboxProviderPost:
			action = "POST_PROVIDER"
		default:
			return "", errSandboxUnconfirmed
		}
		err = tx.QueryRowContext(ctx, "SELECT wlt.apply_sandbox_wallet_funding($1, $2, $3, $4, $5, $6, $7)", c.reference, actor, c.amount, c.providerFee, c.role, action, optionalStanding(c.standingVersion)).Scan(&state)
	}
	if err != nil {
		return "", errSandboxUnconfirmed
	}
	return state, nil
}

// A prepared intent is not money or a posting receipt. Every operation
// admits only its own exact result, including denials under current authority.
func (c sandboxFundingCommand) admitOutcome(state string) error {
	switch c.kind {
	case sandboxStatus:
		if state == "UNAVAILABLE" || state == "UNCONFIRMED" || state == "POSTED" || state == "REVERSED" {
			return nil
		}
	case sandboxProviderPrepare:
		if state == "PREPARED" {
			return nil
		}
	case sandboxSyntheticPost, sandboxProviderPost:
		if state == "POSTED" || state == "REPLAYED" {
			return nil
		}
	case sandboxReverse:
		if state == "REVERSED" || state == "REPLAYED" {
			return nil
		}
		if state == "UNAVAILABLE" {
			return errors.New("original sandbox funding unavailable for this wallet role")
		}
	}
	if state == "CONFLICT" && (c.kind == sandboxProviderPrepare || c.kind == sandboxSyntheticPost || c.kind == sandboxProviderPost || c.kind == sandboxStatus) {
		return errors.New("sandbox reference conflicts with an existing funding intent or posting")
	}
	return errSandboxUnconfirmed
}

// Commit an immutable intent under the current actor before provider inquiry.
// Timeout or refusal retains that identity, never a credit or alternate rail.
func executeSandboxFunding(ctx context.Context, db *sql.DB, origin, token string, command sandboxFundingCommand) (string, error) {
	auth := "Bearer " + token
	if !command.valid() || !validBearer(auth) {
		return "", errors.New("invalid sandbox funding input")
	}
	identity, err := newIdentityReader(origin, false)
	if err != nil {
		return "", err
	}
	actor, status := identity.readOperation(ctx, auth, command.role, "")
	if err := sandboxAuthorityOutcome(ctx, status, actor); err != nil {
		return "", err
	}
	if db == nil {
		return "", errSandboxUnconfirmed
	}
	if command.kind == sandboxProviderPost {
		if command.role == "captain" {
			current, version, err := observeSandboxCaptainStanding(ctx, identity, auth, actor, command.dshOrigin)
			if err != nil {
				return "", err
			}
			actor, command.standingVersion = current, version
		}
		prepare := command
		prepare.kind = sandboxProviderPrepare
		_, preparedActor, err := runSandboxTransaction(ctx, db, identity, auth, actor, prepare, false)
		if errors.Is(err, errSandboxActorChanged) {
			return "", fmt.Errorf("sandbox funding provider actor changed: %w", err)
		}
		if err != nil {
			return "", err
		}
		inquiryCtx, cancel := sandboxAuthorityContext(ctx, preparedActor)
		fee, evidenceErr := verifySandboxProviderEvidence(inquiryCtx, command.providerOrigin, command.reference, preparedActor.ActorID, command.amount, command.role)
		cancel()
		current, err := command.confirm(ctx, identity, auth, preparedActor)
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
	state, _, err := runSandboxTransaction(ctx, db, identity, auth, actor, command, command.kind == sandboxStatus)
	return state, err
}

func (c sandboxFundingCommand) confirm(ctx context.Context, identity identityReader, auth string, actor principal) (principal, error) {
	current, err := confirmSandboxPrincipal(ctx, identity, auth, actor)
	if err != nil {
		return principal{}, err
	}
	if c.standingVersion != 0 {
		verified, version, err := observeSandboxCaptainStanding(ctx, identity, auth, current, c.dshOrigin)
		if err != nil {
			return principal{}, err
		}
		if version != c.standingVersion {
			return principal{}, errSandboxAuthority
		}
		current = verified
	}
	return current, nil
}
