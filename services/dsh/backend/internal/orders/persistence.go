package orders

import (
	"context"
	"database/sql"
	"errors"
	"regexp"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

var (
	orderIDRule          = regexp.MustCompile(`^order-[a-f0-9]{32}$`)
	operationIDRule      = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)
	ErrOrderScope        = errors.New("order unavailable in verified Store scope")
	ErrOperationConflict = errors.New("order operation payload conflict")
	ErrInvalidCommand    = errors.New("invalid preparation command")
)

// PreparationReceipt is the original committed result, not the latest stage
// on a replay. The enclosing owner command must commit before publishing it.
type PreparationReceipt struct {
	Progress Progress
	Replay   bool
}

// RecordPreparation is the single transactional preparation persistence seam.
// It is not an HTTP command and cannot create an Order. The caller must own a
// read-committed transaction, verify current Identity/Store authority before
// calling and again before commit, and derive readiness in that transaction.
// The baseline deliberately grants no serving writes until that admission
// and verified confirmation exist.
func RecordPreparation(ctx context.Context, tx *sql.Tx, schema, orderID, storeID, operationID string, actor identityaccess.VerifiedActor, expected int64, action PreparationAction, readiness AdjustmentReadiness) (PreparationReceipt, error) {
	if tx == nil || !ownerschema.Isolated(schema) || !orderIDRule.MatchString(orderID) ||
		!publicid.Valid(storeID) || !operationIDRule.MatchString(operationID) ||
		!identityaccess.ValidActorID(actor.Subject) || actor.Role != identityaccess.MerchantRole ||
		expected < 1 || expected > maxVersion {
		return PreparationReceipt{}, ErrInvalidCommand
	}
	prefix := pq.QuoteIdentifier(schema)
	var isolation string
	if err := tx.QueryRowContext(ctx, "SHOW transaction_isolation").Scan(&isolation); err != nil {
		return PreparationReceipt{}, err
	}
	if isolation != "read committed" {
		return PreparationReceipt{}, ErrInvalidCommand
	}
	// Lock the one immutable Order and the Store authority, then use fresh
	// read-committed statements. A waiter must observe the prior commit.
	var mode FulfillmentMode
	err := tx.QueryRowContext(ctx, "SELECT i.fulfillment_mode FROM "+prefix+".orders o JOIN "+prefix+".checkout_intents i USING(checkout_id) JOIN "+prefix+".stores s ON s.id=i.store_id WHERE o.order_id=$1 AND i.store_id=$2 AND s.owner_actor_id=$3 FOR UPDATE OF o FOR SHARE OF s", orderID, storeID, actor.Subject).Scan(&mode)
	if errors.Is(err, sql.ErrNoRows) {
		return PreparationReceipt{}, ErrOrderScope
	}
	if err != nil {
		return PreparationReceipt{}, err
	}
	table := prefix + ".order_transitions"
	var prior Progress
	prior.Mode = mode
	var priorActor string
	var priorAction PreparationAction
	err = tx.QueryRowContext(ctx, "SELECT version,stage,acting_actor_id,action FROM "+table+" WHERE order_id=$1 AND operation_id=$2", orderID, operationID).Scan(&prior.Version, &prior.Stage, &priorActor, &priorAction)
	if err == nil {
		if priorActor != actor.Subject || priorAction != action || prior.Version-1 != expected {
			return PreparationReceipt{}, ErrOperationConflict
		}
		if !prior.valid() {
			return PreparationReceipt{}, ErrInvalidProgress
		}
		return PreparationReceipt{Progress: prior, Replay: true}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return PreparationReceipt{}, err
	}
	current := Progress{Mode: mode, Stage: Created, Version: 1}
	err = tx.QueryRowContext(ctx, "SELECT version,stage FROM "+table+" WHERE order_id=$1 ORDER BY version DESC LIMIT 1", orderID).Scan(&current.Version, &current.Stage)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return PreparationReceipt{}, err
	}
	next, err := current.AdvancePreparation(expected, action, readiness)
	if err != nil {
		return PreparationReceipt{}, err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO "+table+" (order_id,version,acting_actor_id,operation_id,action,stage) VALUES ($1,$2,$3,$4,$5,$6)", orderID, next.Version, actor.Subject, operationID, action, next.Stage)
	if err != nil {
		return PreparationReceipt{}, err
	}
	return PreparationReceipt{Progress: next}, nil
}
