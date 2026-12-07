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

type Repository interface {
	Read(context.Context, string) (Standing, error)
	List(context.Context, Status, string, int) ([]Standing, error)
	Apply(context.Context, string, func(context.Context) error) (Standing, error)
	Change(context.Context, Change, func(context.Context) error) (Standing, error)
}

type Service struct {
	identity identityaccess.Sessions
	repo     Repository
}

func NewService(identity identityaccess.Sessions, repo Repository) *Service {
	return &Service{identity: identity, repo: repo}
}

// authorizeActor admits the exact Identity actor, role, and Operations grant.
// The same authority is checked before owner access and before any private
// projection leaves DSH. The empty expected ID is used only at initial admission.
func authorizeActor(ctx context.Context, identity identityaccess.Sessions, bearer string, role identityaccess.ActorRole, expectedID, operation string) (identityaccess.VerifiedActor, error) {
	if identity == nil || ctx.Err() != nil {
		return identityaccess.VerifiedActor{}, ErrOwnerUnavailable
	}
	if bearer == "" || strings.TrimSpace(bearer) != bearer || strings.ContainsAny(bearer, "\r\n\t") {
		return identityaccess.VerifiedActor{}, ErrUnauthorized
	}
	var actor identityaccess.VerifiedActor
	var err error
	if operation == "" {
		actor, err = identity.ResolveCurrentSession(ctx, bearer)
	} else {
		resolver, ok := identity.(interface {
			ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
		})
		allowed := operation == "getCurrentCaptainStanding" && role == identityaccess.CaptainRole
		if role == identityaccess.OperatorRole {
			switch operation {
			case "listOperatorCaptainStandings", "getOperatorCaptainStanding", "changeCaptainStandingByAuthorizedOperator", "listOperatorCaptainInterest", "markOperatorCaptainInterestContacted":
				allowed = true
			}
		}
		if !ok || !allowed {
			return identityaccess.VerifiedActor{}, ErrUnauthorized
		}
		actor, err = resolver.ResolveBrowserOwnerGrant(ctx, bearer, operation)
	}
	if err != nil {
		return identityaccess.VerifiedActor{}, ownerIdentityError(err)
	}
	if !identityaccess.ValidActorID(actor.Subject) {
		return identityaccess.VerifiedActor{}, ErrOwnerUnavailable
	}
	if actor.Role != role || (expectedID != "" && actor.Subject != expectedID) {
		return identityaccess.VerifiedActor{}, ErrForbidden
	}
	if role == identityaccess.OperatorRole && operation == "" {
		if err = identity.RequireOperatorPermission(ctx, bearer, actor.Subject, "operations"); err != nil {
			return identityaccess.VerifiedActor{}, ownerIdentityError(err)
		}
	}
	if ctx.Err() != nil {
		return identityaccess.VerifiedActor{}, ErrOwnerUnavailable
	}
	return actor, nil
}

// Translate Identity's transport decisions only at the Captain domain boundary.
func ownerIdentityError(err error) error {
	switch {
	case errors.Is(err, identityaccess.ErrUnauthorized):
		return ErrUnauthorized
	case errors.Is(err, identityaccess.ErrForbidden):
		return ErrForbidden
	default:
		return ErrOwnerUnavailable
	}
}

func (s *Service) authorize(ctx context.Context, bearer string, role identityaccess.ActorRole) (identityaccess.VerifiedActor, error) {
	if s == nil || s.repo == nil {
		return identityaccess.VerifiedActor{}, ErrOwnerUnavailable
	}
	return authorizeActor(ctx, s.identity, bearer, role, "", "")
}

// Once a command reaches its repository, a failed authority read cannot
// establish that it had no effect. Hide its result and retain the existing
// unknown-outcome recovery contract instead of returning a definitive rejection.
func confirmAuthority(ctx context.Context, identity identityaccess.Sessions, bearer string, actor identityaccess.VerifiedActor, mutation bool, operation string) error {
	_, err := authorizeActor(ctx, identity, bearer, actor.Role, actor.Subject, operation)
	if err != nil && mutation {
		return ErrUnknownResult
	}
	return err
}

// mutationAuthority binds the same original actor, role, credential and
// operation to the actual database commit. The repository owns the timing;
// the service owns the Identity decision and private publication.
func mutationAuthority(identity identityaccess.Sessions, bearer string, actor identityaccess.VerifiedActor, operation string) func(context.Context) error {
	return func(ctx context.Context) error {
		return confirmAuthority(ctx, identity, bearer, actor, false, operation)
	}
}

// commitAuthorityRejection is proof that the repository did not attempt commit.
// It cannot be inferred from a failed post-commit observation.
type commitAuthorityRejection struct{ cause error }

func (e *commitAuthorityRejection) Error() string { return "authority rejected before owner commit" }
func (e *commitAuthorityRejection) Unwrap() error { return e.cause }

func checkCommitAuthority(ctx context.Context, confirm func(context.Context) error) error {
	if confirm == nil || ctx.Err() != nil {
		return &commitAuthorityRejection{cause: ErrOwnerUnavailable}
	}
	if err := confirm(ctx); err != nil {
		return &commitAuthorityRejection{cause: err}
	}
	if ctx.Err() != nil {
		return &commitAuthorityRejection{cause: ErrOwnerUnavailable}
	}
	return nil
}

func settleMutation(ctx context.Context, identity identityaccess.Sessions, bearer string, actor identityaccess.VerifiedActor, operation string, err error) error {
	var rejected *commitAuthorityRejection
	if errors.As(err, &rejected) {
		return rejected.cause
	}
	// The repository distinguishes known pre-commit failures from ambiguous
	// commit attempts. All private results still require a fresh observation.
	if authorityErr := confirmAuthority(ctx, identity, bearer, actor, err == nil || errors.Is(err, ErrUnknownResult), operation); authorityErr != nil {
		return authorityErr
	}
	return err
}

// Apply creates or recovers a DSH application for the current Customer actor.
// The repository must never reactivate an existing suspended/revoked record.
func (s *Service) Apply(ctx context.Context, bearer string) (Standing, error) {
	actor, err := s.authorize(ctx, bearer, identityaccess.CustomerRole)
	if err != nil {
		return Standing{}, err
	}
	standing, err := s.repo.Apply(ctx, actor.Subject, mutationAuthority(s.identity, bearer, actor, ""))
	if err = settleMutation(ctx, s.identity, bearer, actor, "", err); err != nil {
		return Standing{}, err
	}
	return applicationStanding(standing, actor.Subject)
}

// ReadSelfApplication reconciles a possibly committed Customer POST by reading
// the current DSH record for the authenticated actor. A pending application
// never grants Captain privileges. Suspended/revoked details stay private.
func (s *Service) ReadSelfApplication(ctx context.Context, bearer string) (Standing, error) {
	actor, err := s.authorize(ctx, bearer, identityaccess.CustomerRole)
	if err != nil {
		return Standing{}, err
	}
	standing, err := s.repo.Read(ctx, actor.Subject)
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
	return applicationStanding(standing, actor.Subject)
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
func (s *Service) readSelf(ctx context.Context, bearer string, requiredRole identityaccess.ActorRole, operation string) (Standing, error) {
	if s == nil || s.repo == nil {
		return Standing{}, ErrOwnerUnavailable
	}
	if requiredRole != identityaccess.CustomerRole && requiredRole != identityaccess.CaptainRole {
		return Standing{}, ErrForbidden
	}
	actor, err := authorizeActor(ctx, s.identity, bearer, requiredRole, "", operation)
	if err != nil {
		return Standing{}, err
	}
	standing, err := s.repo.Read(ctx, actor.Subject)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, false, operation); authorityErr != nil {
		return Standing{}, authorityErr
	}
	if errors.Is(err, ErrNotEligible) {
		return Standing{}, ErrNotEligible
	}
	if err != nil || standing.ActorID != actor.Subject || !validStandingVersion(standing.Status, standing.Version) {
		return Standing{}, ErrOwnerUnavailable
	}
	if standing.Status != Approved {
		return Standing{}, ErrNotEligible
	}
	return standing, nil
}

// Change requires current Operations authority and a distinct approving actor.
// The repository owns the immutable decision, replay record and audit.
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
	actor, err := authorizeActor(ctx, s.identity, bearer, identityaccess.OperatorRole, "", operation)
	if err != nil {
		return Standing{}, err
	}
	if cmd.Status == Approved && cmd.ActorID == actor.Subject {
		return Standing{}, ErrForbidden
	}
	cmd.ActingActorID = actor.Subject
	standing, err := s.repo.Change(ctx, cmd, mutationAuthority(s.identity, bearer, actor, operation))
	if err = settleMutation(ctx, s.identity, bearer, actor, operation, err); err != nil {
		return Standing{}, err
	}
	if standing.ActorID != cmd.ActorID || standing.Status != cmd.Status ||
		!validStandingVersion(standing.Status, standing.Version) || standing.Version != cmd.ExpectedVersion+1 {
		return Standing{}, ErrOwnerUnavailable
	}
	return standing, nil
}
