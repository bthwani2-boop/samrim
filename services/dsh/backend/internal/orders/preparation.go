package orders

import (
	"errors"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

// FulfillmentMode is frozen at Order confirmation; preparation cannot replace it.
type FulfillmentMode string

const (
	BthwaniCaptain FulfillmentMode = "BTHWANI_CAPTAIN"
	PartnerCaptain FulfillmentMode = "PARTNER_CAPTAIN"
	CustomerPickup FulfillmentMode = "CUSTOMER_PICKUP"
)

// Stage describes operational progress, never financial or custody authority.
type Stage string

const (
	Created                Stage = "CREATED"
	MerchantAccepted       Stage = "MERCHANT_ACCEPTED"
	Preparing              Stage = "PREPARING"
	ReadyForDispatch       Stage = "READY_FOR_DISPATCH"
	ReadyForStoreCaptain   Stage = "READY_FOR_STORE_CAPTAIN"
	ReadyForCustomerPickup Stage = "READY_FOR_PICKUP"
	Delivered              Stage = "DELIVERED"
	PickedUp               Stage = "PICKED_UP"
	Rejected               Stage = "REJECTED"
	Cancelled              Stage = "CANCELLED"
)

type PreparationAction string

const (
	Accept           PreparationAction = "ACCEPT"
	StartPreparation PreparationAction = "START_PREPARATION"
	MarkReady        PreparationAction = "MARK_READY"
)

// AdjustmentReadiness is derived from the Order owner's current consent and
// financial reconciliation evidence, not from a command body. Unknown denies.
type AdjustmentReadiness string

const (
	AdjustmentsPending  AdjustmentReadiness = "PENDING"
	AdjustmentsResolved AdjustmentReadiness = "RESOLVED"
)

var (
	ErrInvalidProgress = errors.New("invalid order progress")
	ErrVersion         = errors.New("order version conflict or exhausted")
	ErrTransition      = errors.New("illegal preparation transition")
	ErrReadiness       = errors.New("order adjustment readiness not established")
)

// Progress is the deterministic part of the single Order lifecycle.
// A future transactional owner must load it from durable state, verify current
// actor/Store scope, derive readiness from actual owner facts, and atomically
// commit the version, audit and operation receipt. This value grants no authority
// to create an Order, release goods, cancel, collect or post money.
type Progress struct {
	Mode    FulfillmentMode
	Stage   Stage
	Version int64
}

func (p Progress) readyStage() Stage {
	switch p.Mode {
	case BthwaniCaptain:
		return ReadyForDispatch
	case PartnerCaptain:
		return ReadyForStoreCaptain
	case CustomerPickup:
		return ReadyForCustomerPickup
	default:
		return ""
	}
}

func (p Progress) valid() bool {
	ready := p.readyStage()
	if ready == "" || !jsonwire.ValidVersion(p.Version) {
		return false
	}
	switch p.Stage {
	case Created:
		return p.Version == 1
	case MerchantAccepted:
		return p.Version == 2
	case Preparing:
		return p.Version == 3
	case Rejected, Cancelled:
		// Terminal states are recognized only to deny further preparation.
		return true
	case Delivered:
		return p.Mode != CustomerPickup
	case PickedUp:
		return p.Mode == CustomerPickup
	default:
		return p.Stage == ready && p.Version == 4
	}
}

// AdvancePreparation computes the next common preparation stage without side
// effects. Replay must be resolved from the owner's operation receipt before
// invoking it. A stale command cannot advance a newer Order.
func (p Progress) AdvancePreparation(expectedVersion int64, action PreparationAction, readiness AdjustmentReadiness) (Progress, error) {
	if !p.valid() {
		return p, ErrInvalidProgress
	}
	if expectedVersion != p.Version || p.Version == jsonwire.MaxExactInteger {
		return p, ErrVersion
	}
	var next Stage
	switch {
	case p.Stage == Created && action == Accept:
		next = MerchantAccepted
	case p.Stage == MerchantAccepted && action == StartPreparation:
		next = Preparing
	case p.Stage == Preparing && action == MarkReady:
		if readiness != AdjustmentsResolved {
			return p, ErrReadiness
		}
		next = p.readyStage()
	default:
		return p, ErrTransition
	}
	return Progress{Mode: p.Mode, Stage: next, Version: p.Version + 1}, nil
}
