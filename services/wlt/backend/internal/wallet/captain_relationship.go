package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
)

var relationshipTerms = regexp.MustCompile("^[0-9a-f]{64}$")

type sandboxRelationshipDecision struct {
	actor, terms, operation, action, dshOrigin string
	revision, standingVersion                  int64
}

func optionalStanding(version int64) any {
	if version == 0 {
		return nil
	}
	return version
}

func (c sandboxRelationshipDecision) valid() bool {
	if !validActorID(c.actor) || !relationshipTerms.MatchString(c.terms) || !financialIDPattern.MatchString(c.operation) || c.revision < 0 || c.revision > maxFinancialVersion-1 {
		return false
	}
	switch c.action {
	case "PROPOSE", "ACTIVATE", "END_FINANCE", "END_CAPTAIN":
		return true
	case "ACCEPT":
		return validLoopbackOwnerOrigin(c.dshOrigin)
	default:
		return false
	}
}
func (c sandboxRelationshipDecision) read(ctx context.Context, identity identityReader, auth string, before principal) (principal, error) {
	if err := sandboxAuthorityOutcome(ctx, http.StatusOK, before); err != nil {
		return principal{}, err
	}
	var p principal
	var status int
	if c.action == "ACCEPT" || c.action == "END_CAPTAIN" {
		p, status = identity.readOperation(ctx, auth, "captain", "")
	} else {
		p, status = identity.finance(ctx, auth)
	}
	if err := sandboxAuthorityOutcome(ctx, status, before); err != nil {
		return principal{}, err
	}
	if (p.ActorID == c.actor) != (c.action == "ACCEPT" || c.action == "END_CAPTAIN") {
		return principal{}, errSandboxAuthority
	}
	return p, nil
}
func (c sandboxRelationshipDecision) confirm(ctx context.Context, identity identityReader, auth string, before principal) (principal, error) {
	ctx, cancel := sandboxAuthorityContext(ctx, before)
	defer cancel()
	p, err := c.read(ctx, identity, auth, before)
	if err != nil {
		return principal{}, err
	}
	p, status := reconcilePrincipal(ctx, before, p)
	if err := sandboxAuthorityOutcome(ctx, status, before); err != nil {
		return principal{}, err
	}
	if c.action == "ACCEPT" {
		verified, version, err := observeSandboxCaptainStanding(ctx, identity, auth, p, c.dshOrigin)
		if err != nil {
			return principal{}, err
		}
		if version != c.standingVersion {
			return principal{}, errSandboxAuthority
		}
		p = verified
	}
	return p, nil
}
func (c sandboxRelationshipDecision) apply(ctx context.Context, tx *sql.Tx, performer string) (string, error) {
	var state string
	err := tx.QueryRowContext(ctx, "SELECT wlt.record_sandbox_captain_financial_relationship($1,$2,$3,$4,$5,$6,$7)",
		c.actor, c.revision, c.terms, c.operation, c.action, performer, optionalStanding(c.standingVersion)).Scan(&state)
	if err != nil {
		return "", errSandboxUnconfirmed
	}
	return state, nil
}
func (c sandboxRelationshipDecision) admitOutcome(state string) error {
	if state == "RECORDED" || state == "REPLAYED" {
		return nil
	}
	return errors.New("sandbox relationship operation conflicts with existing decisions")
}

// RecordSandboxCaptainRelationship is deliberately not a serving route.
// Terms are disposable evidence; it establishes no actual legal agreement.
func RecordSandboxCaptainRelationship(ctx context.Context, db *sql.DB, origin, dshOrigin, token, actor string, revision int64, terms, operation, action string) (string, error) {
	command := sandboxRelationshipDecision{actor: actor, revision: revision, terms: terms, operation: operation, action: action, dshOrigin: dshOrigin}
	auth := "Bearer " + token
	if !command.valid() || !validBearer(auth) || db == nil {
		return "", errors.New("invalid sandbox relationship input")
	}
	identity, err := newIdentityReader(origin, false)
	if err != nil {
		return "", err
	}
	p, err := command.read(ctx, identity, auth, principal{})
	if err != nil {
		return "", err
	}
	if action == "ACCEPT" {
		p, command.standingVersion, err = observeSandboxCaptainStanding(ctx, identity, auth, p, dshOrigin)
		if err != nil {
			return "", err
		}
	}
	state, _, err := runSandboxTransaction(ctx, db, identity, auth, p, command, false)
	return state, err
}
