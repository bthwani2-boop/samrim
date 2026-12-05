package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
)

var relationshipTerms = regexp.MustCompile("^[0-9a-f]{64}$")
var relationshipOperation = regexp.MustCompile("^[a-zA-Z0-9._-]{8,128}$")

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

// Read actual DSH standing, not a WLT copy of operational eligibility.
func readSandboxCaptainStanding(ctx context.Context, identity identityReader, auth, actor, origin string) (int64, error) {
	if !validLoopbackOwnerOrigin(origin) {
		return 0, errSandboxUnconfirmed
	}
	var result struct {
		ActorID string `json:"actorId"`
		Status  string `json:"status"`
		Version int64  `json:"version"`
	}
	status := identity.readBoundedOwner(ctx, auth, origin+"/v1/captains/me/standing", &result, identityReplyLimit, dshCaptainStandingDocument)
	if status != http.StatusOK {
		return 0, sandboxAuthorityFailure(status)
	}
	if result.ActorID != actor || result.Status != "APPROVED" || result.Version < 1 || result.Version > 9007199254740989 {
		return 0, errSandboxAuthority
	}
	return result.Version, nil
}

func (c sandboxRelationshipDecision) valid() bool {
	if !validActorID(c.actor) || !relationshipTerms.MatchString(c.terms) || !relationshipOperation.MatchString(c.operation) || c.revision < 0 || c.revision > 9007199254740990 {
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
func (c sandboxRelationshipDecision) read(ctx context.Context, identity identityReader, auth string) (principal, error) {
	var p principal
	var status int
	if c.action == "ACCEPT" || c.action == "END_CAPTAIN" {
		p, status = identity.readRole(ctx, auth, "captain")
	} else {
		p, status = identity.finance(ctx, auth)
	}
	if status != http.StatusOK {
		return principal{}, sandboxAuthorityFailure(status)
	}
	if (p.ActorID == c.actor) != (c.action == "ACCEPT" || c.action == "END_CAPTAIN") {
		return principal{}, errSandboxAuthority
	}
	return p, nil
}
func (c sandboxRelationshipDecision) confirm(ctx context.Context, identity identityReader, auth string, before principal) (principal, error) {
	p, err := c.read(ctx, identity, auth)
	if err != nil {
		return principal{}, err
	}
	p, status := reconcilePrincipal(ctx, before, p)
	if status != http.StatusOK {
		return principal{}, sandboxAuthorityFailure(status)
	}
	if c.action == "ACCEPT" {
		version, err := readSandboxCaptainStanding(ctx, identity, auth, p.ActorID, c.dshOrigin)
		if err != nil {
			return principal{}, err
		}
		if version != c.standingVersion {
			return principal{}, errSandboxAuthority
		}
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
	p, err := command.read(ctx, identity, auth)
	if err != nil {
		return "", err
	}
	if action == "ACCEPT" {
		command.standingVersion, err = readSandboxCaptainStanding(ctx, identity, auth, p.ActorID, dshOrigin)
		if err != nil {
			return "", err
		}
	}
	state, _, err := runSandboxTransaction(ctx, db, identity, auth, p, command, false)
	return state, err
}
