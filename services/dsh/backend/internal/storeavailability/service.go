package storeavailability

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

var (
	ErrUnauthorized          = identityaccess.ErrUnauthorized
	ErrIdentityUnavailable   = identityaccess.ErrIdentityUnavailable
	ErrForbidden             = identityaccess.ErrForbidden
	ErrStoreOwnerUnavailable = errors.New("STORE_OWNER_UNAVAILABLE")
	ErrInvalidChange         = errors.New("INVALID_OPERATIONAL_CHANGE")
	ErrPolicyUnavailable     = errors.New("OPERATIONAL_POLICY_UNAVAILABLE")
	ErrPolicyVersionConflict = errors.New("OPERATIONAL_POLICY_VERSION_CONFLICT")
	ErrVersionConflict       = errors.New("STORE_AVAILABILITY_VERSION_CONFLICT")
	ErrOperationConflict     = errors.New("IDEMPOTENCY_KEY_REUSED")
	ErrStoreMissing          = errors.New("STORE_NOT_FOUND")
	ErrUnknownResult         = errors.New("OPERATION_RESULT_UNKNOWN")
)

// Keep the Store consumer vocabulary tied to the same verified principal;
// aliases do not introduce another identity type or authority.
type ActorRole = identityaccess.ActorRole
type VerifiedActor = identityaccess.VerifiedActor

const (
	MerchantRole = identityaccess.MerchantRole
	OperatorRole = identityaccess.OperatorRole
)

type IdentitySessions interface {
	// ResolveCurrentSession must contact Identity's current authoritative session
	// state, never decode an unverified client-supplied actor header.
	ResolveCurrentSession(context.Context, string) (VerifiedActor, error)
	RequireOperatorPermission(context.Context, string, string, string) error
}
type StoreGrants interface {
	// DSH checks current Store ownership or an accepted, nonrevoked store_operations grant.
	RequireStoreAction(context.Context, string, string, string) error
	// StoreTimezone is the approved DSH Store/City IANA zone; client must not choose it.
	StoreTimezone(context.Context, string) (string, error)
}
type Limits struct {
	MaxPause              time.Duration
	MaxPreparationMinutes int
	Version               int64
}
type PolicySource interface {
	// Read only from current DSH Operator Policies, never from a UI default.
	CurrentLimits(context.Context, string) (Limits, error)
}
type Snapshot struct {
	StoreID            string         `json:"storeId"`
	Timezone           string         `json:"timezone"`
	Weekly             []WeeklyWindow `json:"weekly"`
	PausedUntil        *time.Time     `json:"pausedUntil,omitempty"`
	PreparationMinutes int            `json:"preparationMinutes"`
	Version            int64          `json:"version"`
	ActingActorID      string         `json:"actingActorId"`
	Reason             string         `json:"reason"`
}
type Change struct {
	// Wire precision that Go's time parser cannot retain; excluded from the historical JSON hash.
	pausePrecisionLost bool
	StoreID            string
	OperationID        string
	ExpectedVersion    int64
	Timezone           string
	Weekly             []WeeklyWindow
	PausedUntil        *time.Time
	PreparationMinutes int
	Reason             string
}

// Wire precision must be checked before Go's time parser truncates fractional
// digits. PostgreSQL timestamptz retains at most six significant digits.
// Callers must also admit the timestamp with the native RFC3339 parser.
func pauseWireFitsStorage(raw string) bool {
	if i := strings.IndexAny(raw, ".,"); i >= 0 {
		fraction := raw[i+1:]
		if end := strings.IndexAny(fraction, "Z+-"); end >= 0 {
			fraction = fraction[:end]
		}
		return len(strings.TrimRight(fraction, "0")) <= 6
	}
	return true
}

// New pauses must survive the PostgreSQL timestamptz representation exactly.
func (c Change) pauseFitsStorage() bool {
	return !c.pausePrecisionLost && (c.PausedUntil == nil || c.PausedUntil.Nanosecond()%1000 == 0)
}

type AuthorizedChange struct {
	Change
	ActorID         string
	AuthoritySource string
	PolicyVersion   int64
}
type Repository interface {
	Read(context.Context, string) (Snapshot, error)
	ReadAuthorized(context.Context, string, string, string) (Snapshot, error)
	// ReplayAuthorized rechecks current Store scope and compares the exact
	// original request against immutable command/audit metadata, without writes.
	ReplayAuthorized(context.Context, AuthorizedChange) (Snapshot, bool, error)
	Apply(context.Context, AuthorizedChange) (Snapshot, bool, error)
}

type Service struct {
	identity IdentitySessions
	grants   StoreGrants
	policies PolicySource
	repo     Repository
	now      func() time.Time
}

// All operational revisions crossing JSON number boundaries share the same exact
// interoperable integer domain. Version zero is reserved for unconfigured city
// policies, never a Store availability snapshot.
const maxOperationalVersion int64 = 9007199254740991

func validOperationalVersion(version int64) bool {
	return version >= 1 && version <= maxOperationalVersion
}

func validAvailabilityExpectedVersion(version int64) bool {
	return version >= 1 && version < maxOperationalVersion
}

var operationIDRule = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)

func NewService(identity IdentitySessions, grants StoreGrants, policies PolicySource, repo Repository) (*Service, error) {
	if identity == nil || grants == nil || policies == nil || repo == nil {
		return nil, ErrUnauthorized
	}
	return &Service{identity: identity, grants: grants, policies: policies, repo: repo, now: time.Now}, nil
}

// The same service and Store grant authorize native sessions and exact browser grants.
type availabilityCredential struct {
	token     string
	operation string // empty for the native session contract
}

func (s *Service) authorize(ctx context.Context, credential availabilityCredential, storeID string) (VerifiedActor, string, error) {
	token := credential.token
	if strings.TrimSpace(token) == "" || strings.TrimSpace(storeID) == "" {
		return VerifiedActor{}, "", ErrUnauthorized
	}
	var actor VerifiedActor
	var err error
	if credential.operation == "" {
		actor, err = s.identity.ResolveCurrentSession(ctx, token)
	} else {
		resolver, ok := s.identity.(interface {
			ResolveBrowserOwnerGrant(context.Context, string, string) (VerifiedActor, error)
		})
		if !ok {
			return VerifiedActor{}, "", ErrIdentityUnavailable
		}
		actor, err = resolver.ResolveBrowserOwnerGrant(ctx, token, credential.operation)
	}

	if errors.Is(err, ErrIdentityUnavailable) {
		return VerifiedActor{}, "", ErrIdentityUnavailable
	}
	if errors.Is(err, ErrForbidden) {
		return VerifiedActor{}, "", ErrForbidden
	}
	if err != nil || !identityaccess.ValidActorID(actor.Subject) {
		return VerifiedActor{}, "", ErrUnauthorized
	}
	switch actor.Role {
	case MerchantRole:
		if err = s.grants.RequireStoreAction(ctx, actor.Subject, storeID, "store_operations"); err != nil {
			if errors.Is(err, ErrForbidden) || errors.Is(err, ErrStoreMissing) {
				return VerifiedActor{}, "", ErrForbidden
			}
			return VerifiedActor{}, "", ErrStoreOwnerUnavailable
		}
		return actor, "MERCHANT_STORE_GRANT", nil
	case OperatorRole:
		// Identity resolves a sealed availability purpose against current Operations
		// permission. A native bearer instead needs the explicit permission read.
		if credential.operation == "" {
			if err = s.identity.RequireOperatorPermission(ctx, token, actor.Subject, "operations"); err != nil {
				if errors.Is(err, ErrIdentityUnavailable) {
					return VerifiedActor{}, "", ErrIdentityUnavailable
				}
				if errors.Is(err, ErrUnauthorized) {
					return VerifiedActor{}, "", ErrUnauthorized
				}
				return VerifiedActor{}, "", ErrForbidden
			}
		}
		return actor, "OPERATOR_OPERATIONS", nil
	default:
		return VerifiedActor{}, "", ErrForbidden
	}
}
func (s *Service) ReadForActor(ctx context.Context, token, storeID string) (Snapshot, error) {
	return s.readForActor(ctx, availabilityCredential{token: token}, storeID)
}
func (s *Service) readForActor(ctx context.Context, credential availabilityCredential, storeID string) (Snapshot, error) {
	actor, authority, err := s.authorize(ctx, credential, storeID)
	if err != nil {
		return Snapshot{}, err
	}
	snapshot, err := s.repo.ReadAuthorized(ctx, storeID, actor.Subject, authority)
	if credential.operation != "" {
		if check := s.confirmAvailabilityActor(ctx, credential, storeID, actor, authority); check != nil {
			return Snapshot{}, check
		}
	}
	return snapshot, err
}
func (s *Service) Change(ctx context.Context, token string, change Change) (Snapshot, bool, error) {
	return s.change(ctx, availabilityCredential{token: token}, change)
}
func (s *Service) confirmAvailabilityActor(ctx context.Context, credential availabilityCredential, storeID string, actor VerifiedActor, authority string) error {
	current, source, err := s.authorize(ctx, credential, storeID)
	if err != nil {
		return err
	}
	if current != actor || source != authority {
		return ErrUnauthorized
	}
	return nil
}
func (s *Service) change(ctx context.Context, credential availabilityCredential, change Change) (Snapshot, bool, error) {
	actor, authority, err := s.authorize(ctx, credential, change.StoreID)
	if err != nil {
		return Snapshot{}, false, err
	}
	if !operationIDRule.MatchString(change.OperationID) || !validAvailabilityExpectedVersion(change.ExpectedVersion) ||
		len([]rune(strings.TrimSpace(change.Reason))) < 1 ||
		len([]rune(change.Reason)) > 300 || change.PreparationMinutes < 0 || change.PreparationMinutes > 1440 {
		return Snapshot{}, false, ErrInvalidChange
	}
	change.Reason = strings.TrimSpace(change.Reason)
	// A committed command is historical fact. Reconcile it before re-evaluating
	// a now-expired pause or newer policy/timezone, but only after current auth.
	if previous, found, replayErr := s.repo.ReplayAuthorized(ctx, AuthorizedChange{
		Change: change, ActorID: actor.Subject, AuthoritySource: authority,
	}); replayErr != nil || found {
		if credential.operation != "" && found {
			if check := s.confirmAvailabilityActor(ctx, credential, change.StoreID, actor, authority); check != nil {
				return Snapshot{}, false, ErrUnknownResult
			}
		}
		return previous, found, replayErr
	}
	if !change.pauseFitsStorage() {
		return Snapshot{}, false, ErrInvalidChange
	}
	approvedTimezone, lookupErr := s.grants.StoreTimezone(ctx, change.StoreID)
	if lookupErr != nil {
		return Snapshot{}, false, ErrPolicyUnavailable
	}
	if approvedTimezone == "" {
		return Snapshot{}, false, ErrInvalidTimezone
	}
	if change.Timezone != "" && change.Timezone != approvedTimezone {
		return Snapshot{}, false, ErrInvalidChange
	}
	if _, err = loadStoreTimezone(approvedTimezone); err != nil {
		return Snapshot{}, false, ErrInvalidTimezone
	}
	change.Timezone = approvedTimezone
	if err = ValidateSchedule(change.Weekly); err != nil {
		return Snapshot{}, false, err
	}
	limits, err := s.policies.CurrentLimits(ctx, change.StoreID)
	if err != nil {
		return Snapshot{}, false, ErrPolicyUnavailable
	}
	if !validOperationalVersion(limits.Version) || limits.MaxPreparationMinutes < 0 || limits.MaxPreparationMinutes > 1440 || limits.MaxPause < 0 || limits.MaxPause > 31536000*time.Second {
		return Snapshot{}, false, ErrPolicyUnavailable
	}
	if change.PreparationMinutes > limits.MaxPreparationMinutes {
		return Snapshot{}, false, ErrInvalidChange
	}
	if change.PausedUntil != nil {
		remaining := change.PausedUntil.Sub(s.now())
		if limits.MaxPause <= 0 || remaining <= 0 || remaining > limits.MaxPause {
			return Snapshot{}, false, ErrInvalidChange
		}
	}
	if credential.operation != "" {
		if check := s.confirmAvailabilityActor(ctx, credential, change.StoreID, actor, authority); check != nil {
			return Snapshot{}, false, check
		}
	}
	snapshot, replay, err := s.repo.Apply(ctx, AuthorizedChange{
		Change: change, ActorID: actor.Subject, AuthoritySource: authority, PolicyVersion: limits.Version,
	})
	if credential.operation != "" && err == nil {
		if check := s.confirmAvailabilityActor(ctx, credential, change.StoreID, actor, authority); check != nil {
			return Snapshot{}, false, ErrUnknownResult
		}
	}
	return snapshot, replay, err
}
