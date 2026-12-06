// Package captainstanding owns DSH Captain operational eligibility.
// Global Captain roles and credentials remain exclusively Identity-owned.
package captainstanding

import (
	"context"
	"errors"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
)

var (
	ErrUnauthorized     = errors.New("UNAUTHORIZED")
	ErrForbidden        = errors.New("FORBIDDEN")
	ErrNotEligible      = errors.New("CAPTAIN_NOT_ELIGIBLE")
	ErrOwnerUnavailable = errors.New("OWNER_UNAVAILABLE")
	ErrInvalidChange    = errors.New("INVALID_REQUEST")
	ErrVersionConflict  = errors.New("CAPTAIN_STANDING_VERSION_CONFLICT")
	ErrUnknownResult    = errors.New("OPERATION_RESULT_UNKNOWN")
	ErrNotFound         = errors.New("NOT_FOUND")
)

type Status string

const (
	Pending   Status = "PENDING"
	Approved  Status = "APPROVED"
	Suspended Status = "SUSPENDED"
	Revoked   Status = "REVOKED"
)

// Reserve exact JSON revisions for withdrawal of eligibility and terminal
// revocation. Never grant a standing that cannot be suspended and revoked.
func validStandingVersion(status Status, version int64) bool {
	if version < 1 {
		return false
	}
	switch status {
	case Pending, Approved:
		return version <= jsonwire.MaxExactInteger-2
	case Suspended:
		return version <= jsonwire.MaxExactInteger-1
	case Revoked:
		return version <= jsonwire.MaxExactInteger
	default:
		return false
	}
}
func validChangeVersion(status Status, expected int64) bool {
	return jsonwire.ValidExpectedVersion(expected) && validStandingVersion(status, expected+1)
}

type Actor struct {
	ID   string
	Role string
}

type Standing struct {
	ActorID string `json:"actorId"`
	Status  Status `json:"status"`
	Version int64  `json:"version"`
}

type Change struct {
	ActorID         string
	Status          Status
	ExpectedVersion int64
	OperationID     string
	Reason          string
	ActingActorID   string
}

type Identity interface {
	Resolve(context.Context, string) (Actor, error)
	RequireOperations(context.Context, string, string) error
}

type Repository interface {
	Read(context.Context, string) (Standing, error)
	List(context.Context, Status, string, int) ([]Standing, error)
	Apply(context.Context, string) (Standing, error)
	Change(context.Context, Change) (Standing, error)
}

type Service struct {
	identity Identity
	repo     Repository
}

func NewService(identity Identity, repo Repository) *Service {
	return &Service{identity: identity, repo: repo}
}

// authorizeActor admits the exact Identity actor, role, and Operations grant.
// The same authority is checked before owner access and before any private
// projection leaves DSH. The empty expected ID is used only at initial admission.
func authorizeActor(ctx context.Context, identity Identity, bearer, role, expectedID, operation string) (Actor, error) {
	if identity == nil || ctx.Err() != nil {
		return Actor{}, ErrOwnerUnavailable
	}
	if bearer == "" || strings.TrimSpace(bearer) != bearer || strings.ContainsAny(bearer, "\r\n\t") {
		return Actor{}, ErrUnauthorized
	}
	var actor Actor
	var err error
	if operation == "" {
		actor, err = identity.Resolve(ctx, bearer)
	} else {
		resolver, ok := identity.(interface {
			ResolveStandingGrant(context.Context, string, string) (Actor, error)
		})
		allowed := operation == "getCurrentCaptainStanding" && role == "captain"
		if role == "operator" {
			switch operation {
			case "listOperatorCaptainStandings", "getOperatorCaptainStanding", "changeCaptainStandingByAuthorizedOperator", "listOperatorCaptainInterest", "markOperatorCaptainInterestContacted":
				allowed = true
			}
		}
		if !ok || !allowed {
			return Actor{}, ErrUnauthorized
		}
		actor, err = resolver.ResolveStandingGrant(ctx, bearer, operation)
	}
	if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) {
		return Actor{}, err
	}
	if err != nil || !identityaccess.ValidActorID(actor.ID) {
		return Actor{}, ErrOwnerUnavailable
	}
	if actor.Role != role || (expectedID != "" && actor.ID != expectedID) {
		return Actor{}, ErrForbidden
	}
	if role == "operator" && operation == "" {
		if err = identity.RequireOperations(ctx, bearer, actor.ID); err != nil {
			if errors.Is(err, ErrUnauthorized) || errors.Is(err, ErrForbidden) {
				return Actor{}, err
			}
			return Actor{}, ErrOwnerUnavailable
		}
	}
	if ctx.Err() != nil {
		return Actor{}, ErrOwnerUnavailable
	}
	return actor, nil
}

func (s *Service) authorize(ctx context.Context, bearer, role string) (Actor, error) {
	if s == nil || s.repo == nil {
		return Actor{}, ErrOwnerUnavailable
	}
	return authorizeActor(ctx, s.identity, bearer, role, "", "")
}

// Once a command reaches its repository, a failed authority read cannot
// establish that it had no effect. Hide its result and retain the existing
// unknown-outcome recovery contract instead of returning a definitive rejection.
func confirmAuthority(ctx context.Context, identity Identity, bearer string, actor Actor, mutation bool, operation string) error {
	_, err := authorizeActor(ctx, identity, bearer, actor.Role, actor.ID, operation)
	if err != nil && mutation {
		return ErrUnknownResult
	}
	return err
}

// Apply creates or recovers a DSH application for the current Customer actor.
// The repository must never reactivate an existing suspended/revoked record.
func (s *Service) Apply(ctx context.Context, bearer string) (Standing, error) {
	actor, err := s.authorize(ctx, bearer, "customer")
	if err != nil {
		return Standing{}, err
	}
	standing, err := s.repo.Apply(ctx, actor.ID)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, true, ""); authorityErr != nil {
		return Standing{}, authorityErr
	}
	if err != nil {
		return Standing{}, err
	}
	return applicationStanding(standing, actor.ID)
}

// ReadSelfApplication reconciles a possibly committed Customer POST by reading
// the current DSH record for the authenticated actor. A pending application
// never grants Captain privileges. Suspended/revoked details stay private.
func (s *Service) ReadSelfApplication(ctx context.Context, bearer string) (Standing, error) {
	actor, err := s.authorize(ctx, bearer, "customer")
	if err != nil {
		return Standing{}, err
	}
	standing, err := s.repo.Read(ctx, actor.ID)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, false, ""); authorityErr != nil {
		return Standing{}, authorityErr
	}
	if errors.Is(err, ErrNotEligible) || errors.Is(err, ErrNotFound) {
		return Standing{}, ErrNotFound
	}
	if err != nil {
		return Standing{}, ErrOwnerUnavailable
	}
	if standing.ActorID == "" {
		return Standing{}, ErrNotFound
	}
	return applicationStanding(standing, actor.ID)
}

func applicationStanding(standing Standing, actorID string) (Standing, error) {
	if standing.ActorID != actorID || !validStandingVersion(standing.Status, standing.Version) {
		return Standing{}, ErrOwnerUnavailable
	}
	switch standing.Status {
	case Pending, Approved:
		return standing, nil
	case Suspended, Revoked:
		return Standing{}, ErrNotEligible
	default:
		return Standing{}, ErrOwnerUnavailable
	}
}

// ReadSelf uses current Identity authentication and current DSH standing,
// followed by a fresh Identity check bound to the same actor and role.
func (s *Service) ReadSelf(ctx context.Context, bearer, requiredRole string) (Standing, error) {
	return s.readSelf(ctx, bearer, requiredRole, "")
}
func (s *Service) readSelf(ctx context.Context, bearer, requiredRole, operation string) (Standing, error) {
	if s == nil || s.repo == nil {
		return Standing{}, ErrOwnerUnavailable
	}
	if requiredRole != "customer" && requiredRole != "captain" {
		return Standing{}, ErrForbidden
	}
	actor, err := authorizeActor(ctx, s.identity, bearer, requiredRole, "", operation)
	if err != nil {
		return Standing{}, err
	}
	standing, err := s.repo.Read(ctx, actor.ID)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, false, operation); authorityErr != nil {
		return Standing{}, authorityErr
	}
	if errors.Is(err, ErrNotEligible) {
		return Standing{}, ErrNotEligible
	}
	if err != nil || standing.ActorID != actor.ID || !validStandingVersion(standing.Status, standing.Version) {
		return Standing{}, ErrOwnerUnavailable
	}
	if standing.Status != Approved {
		return Standing{}, ErrNotEligible
	}
	return standing, nil
}

// Change requires current Operations authority and a distinct approving actor.
// The repository owns the immutable decision, replay record and audit.
func (s *Service) Change(ctx context.Context, bearer string, cmd Change) (Standing, error) {
	return s.change(ctx, bearer, cmd, "")
}

func (s *Service) change(ctx context.Context, bearer string, cmd Change, operation string) (Standing, error) {
	if s == nil || s.repo == nil {
		return Standing{}, ErrOwnerUnavailable
	}
	if !reviewActorID(cmd.ActorID) || !validChangeVersion(cmd.Status, cmd.ExpectedVersion) ||
		(cmd.Status != Approved && cmd.Status != Suspended && cmd.Status != Revoked) ||
		!publicid.ValidOperation(cmd.OperationID) ||
		len(strings.TrimSpace(cmd.Reason)) < 1 || len([]rune(cmd.Reason)) > 300 ||
		cmd.ActingActorID != "" {
		return Standing{}, ErrInvalidChange
	}
	actor, err := authorizeActor(ctx, s.identity, bearer, "operator", "", operation)
	if err != nil {
		return Standing{}, err
	}
	if cmd.Status == Approved && cmd.ActorID == actor.ID {
		return Standing{}, ErrForbidden
	}
	cmd.ActingActorID = actor.ID
	standing, err := s.repo.Change(ctx, cmd)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, true, operation); authorityErr != nil {
		return Standing{}, authorityErr
	}
	if err != nil {
		return Standing{}, err
	}
	if standing.ActorID != cmd.ActorID || standing.Status != cmd.Status ||
		!validStandingVersion(standing.Status, standing.Version) || standing.Version != cmd.ExpectedVersion+1 {
		return Standing{}, ErrOwnerUnavailable
	}
	return standing, nil
}
