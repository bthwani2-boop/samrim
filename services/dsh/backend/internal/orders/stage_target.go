package orders

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

// StageTargetChange is a complete approval, not an operational fallback.
// No request may choose its effective time or an arbitrary resulting version.
type StageTargetChange struct {
	Mode                          FulfillmentMode
	Stage                         Stage
	OperationID                   string
	ExpectedVersion               int64
	TargetMinutes, WarningMinutes int
	Reason                        string
}

type StageTarget struct {
	Mode           FulfillmentMode `json:"fulfillmentMode"`
	Stage          Stage           `json:"stage"`
	Version        int64           `json:"version"`
	TargetMinutes  int             `json:"targetMinutes"`
	WarningMinutes int             `json:"warningMinutes"`
	ApprovedBy     string          `json:"approvedBy"`
	Reason         string          `json:"reason"`
	EffectiveAt    time.Time       `json:"effectiveAt"`
}

type StageTargetReceipt struct {
	Target StageTarget
	Replay bool
}

func validTargetScope(mode FulfillmentMode, stage Stage) bool {
	ready := (Progress{Mode: mode}).readyStage()
	return ready != "" && (stage == Created || stage == MerchantAccepted || stage == Preparing || stage == ready)
}

func validTargetReason(reason string) bool {
	return utf8.ValidString(reason) && reason != "" && strings.TrimSpace(reason) == reason &&
		utf8.RuneCountInString(reason) <= 300 && !strings.ContainsFunc(reason, unicode.IsControl)
}

func validStageTargetChange(change StageTargetChange, actor identityaccess.VerifiedActor) bool {
	return actor.Role == identityaccess.OperatorRole && identityaccess.ValidActorID(actor.Subject) &&
		validTargetScope(change.Mode, change.Stage) && publicid.ValidOperation(change.OperationID) &&
		jsonwire.ValidExpectedCounter(change.ExpectedVersion) &&
		change.TargetMinutes >= 1 && change.TargetMinutes <= 1440 &&
		change.WarningMinutes >= 0 && change.WarningMinutes < change.TargetMinutes && validTargetReason(change.Reason)
}

func scanStageTarget(row *sql.Row) (StageTarget, error) {
	var target StageTarget
	if err := row.Scan(&target.Mode, &target.Stage, &target.Version, &target.TargetMinutes, &target.WarningMinutes, &target.ApprovedBy, &target.Reason, &target.EffectiveAt); err != nil {
		return StageTarget{}, err
	}
	target.EffectiveAt = target.EffectiveAt.UTC()
	if !validTargetScope(target.Mode, target.Stage) || !jsonwire.ValidVersion(target.Version) ||
		target.TargetMinutes < 1 || target.TargetMinutes > 1440 || target.WarningMinutes < 0 || target.WarningMinutes >= target.TargetMinutes ||
		!identityaccess.ValidActorID(target.ApprovedBy) || !validTargetReason(target.Reason) || target.EffectiveAt.IsZero() {
		return StageTarget{}, ErrInvalidProgress
	}
	if _, err := target.EffectiveAt.MarshalJSON(); err != nil {
		return StageTarget{}, ErrInvalidProgress
	}
	return target, nil
}

const StageTargetPath = "/v1/operators/order-stage-targets/{mode}/{stage}"

const targetProjection = "fulfillment_mode,stage,version,target_minutes,warning_minutes,acting_actor_id,reason,effective_at"

type unconfiguredStageTarget struct {
	Mode    FulfillmentMode `json:"fulfillmentMode"`
	Stage   Stage           `json:"stage"`
	Version int64           `json:"version"`
}

// Read the canonical approval history without acquiring write authority.
// Version zero selects the current approval, not an invented default target.
func readStageTarget(ctx context.Context, db *sql.DB, schema string, mode FulfillmentMode, stage Stage, version int64) (any, error) {
	if !validTargetScope(mode, stage) || (version != 0 && !jsonwire.ValidVersion(version)) {
		return nil, ErrInvalidCommand
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	if err = admitOrderTransaction(ctx, tx, schema, false); err != nil {
		return nil, err
	}
	if err = ownerschema.BindTransaction(ctx, tx, schema); err != nil {
		return nil, err
	}
	target, err := scanStageTarget(tx.QueryRowContext(ctx,
		"SELECT "+targetProjection+" FROM order_stage_target_versions WHERE fulfillment_mode=$1 AND stage=$2 AND ($3::bigint=0 OR version=$3) ORDER BY version DESC LIMIT 1", mode, stage, version))
	if errors.Is(err, sql.ErrNoRows) {
		if err = tx.Commit(); err != nil {
			return nil, err
		}
		if version != 0 {
			return nil, ErrOrderScope
		}
		return unconfiguredStageTarget{Mode: mode, Stage: stage}, nil
	}
	if err != nil {
		return nil, err
	}
	if target.Mode != mode || target.Stage != stage || (version != 0 && target.Version != version) {
		return nil, ErrInvalidProgress
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return target, nil
}

func targetByOperation(ctx context.Context, tx *sql.Tx, table, operation string) (StageTarget, error) {
	return scanStageTarget(tx.QueryRowContext(ctx, "SELECT "+targetProjection+" FROM "+table+" WHERE operation_id=$1", operation))
}

func targetReceipt(target StageTarget, change StageTargetChange, actor identityaccess.VerifiedActor) (StageTargetReceipt, error) {
	if target.Mode != change.Mode || target.Stage != change.Stage || target.Version != change.ExpectedVersion+1 ||
		target.TargetMinutes != change.TargetMinutes || target.WarningMinutes != change.WarningMinutes ||
		target.ApprovedBy != actor.Subject || target.Reason != change.Reason {
		return StageTargetReceipt{}, ErrOperationConflict
	}
	return StageTargetReceipt{Target: target, Replay: true}, nil
}

// RecordStageTarget is the sole transactional approval persistence seam.
// The enclosing owner command must establish current platform_policies
// authority before dispatch, reverify before commit and reconcile unknown
// outcomes using the same operation ID. This is not a serving write grant.
func RecordStageTarget(ctx context.Context, tx *sql.Tx, schema string, actor identityaccess.VerifiedActor, change StageTargetChange) (StageTargetReceipt, error) {
	if !validStageTargetChange(change, actor) {
		return StageTargetReceipt{}, ErrInvalidCommand
	}
	if err := admitOrderTransaction(ctx, tx, schema, true); err != nil {
		return StageTargetReceipt{}, err
	}
	prefix := pq.QuoteIdentifier(schema)
	table := prefix + ".order_stage_target_versions"
	if _, err := tx.ExecContext(ctx, "SELECT "+prefix+".lock_order_stage_target($1,$2)", change.Mode, change.Stage); err != nil {
		return StageTargetReceipt{}, err
	}
	prior, err := targetByOperation(ctx, tx, table, change.OperationID)
	if err == nil {
		return targetReceipt(prior, change, actor)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return StageTargetReceipt{}, err
	}
	var version int64
	if err := tx.QueryRowContext(ctx, "SELECT COALESCE(max(version),0) FROM "+table+" WHERE fulfillment_mode=$1 AND stage=$2", change.Mode, change.Stage).Scan(&version); err != nil {
		return StageTargetReceipt{}, err
	}
	if version != change.ExpectedVersion {
		return StageTargetReceipt{}, ErrVersion
	}
	target, err := scanStageTarget(tx.QueryRowContext(ctx, "INSERT INTO "+table+" (fulfillment_mode,stage,version,operation_id,target_minutes,warning_minutes,acting_actor_id,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(operation_id) DO NOTHING RETURNING "+targetProjection,
		change.Mode, change.Stage, version+1, change.OperationID, change.TargetMinutes, change.WarningMinutes, actor.Subject, change.Reason))
	// The same operation may race across two different scope locks.
	if errors.Is(err, sql.ErrNoRows) {
		prior, err = targetByOperation(ctx, tx, table, change.OperationID)
		if err != nil {
			return StageTargetReceipt{}, err
		}
		return targetReceipt(prior, change, actor)
	}
	if err != nil {
		return StageTargetReceipt{}, err
	}
	receipt, err := targetReceipt(target, change, actor)
	if err != nil {
		return StageTargetReceipt{}, err
	}
	receipt.Replay = false
	return receipt, nil
}
