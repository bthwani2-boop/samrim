package orders

import (
	"context"
	"database/sql"
	"errors"
	"regexp"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
)

var (
	orderIDRule = regexp.MustCompile(`^order-[a-f0-9]{32}$`)

	ErrOrderScope        = errors.New("order unavailable in verified scope")
	ErrOperationConflict = errors.New("order operation payload conflict")
	ErrInvalidCommand    = errors.New("invalid order command")
)

// PreparationReceipt is the original committed result, not the latest stage
// on a replay. The enclosing owner command must commit before publishing it.
type PreparationReceipt struct {
	Progress Progress
	Replay   bool
}

type recordedTransition struct {
	Progress
	actor, operation string
	action           PreparationAction
}

func bindOrderTransaction(ctx context.Context, tx *sql.Tx, schema string, write bool) error {
	if tx == nil || !ownerschema.Isolated(schema) {
		return ErrInvalidCommand
	}
	var database, role, isolation string
	var sameRole, readOnly bool
	err := tx.QueryRowContext(ctx, "SELECT pg_catalog.current_database(),current_user,session_user=current_user,pg_catalog.current_setting('transaction_isolation'),pg_catalog.current_setting('transaction_read_only')='on'").Scan(&database, &role, &sameRole, &isolation, &readOnly)
	if err != nil {
		return err
	}
	if !ownerschema.IsolatedCheckoutPrincipal(database, role, sameRole) ||
		(write && (readOnly || isolation != "read committed")) ||
		(!write && (!readOnly || isolation != "repeatable read")) {
		return ErrInvalidCommand
	}
	return ownerschema.BindTransaction(ctx, tx, schema)
}

func validOrderSelector(orderID, storeID string, actor identityaccess.VerifiedActor) bool {
	return orderIDRule.MatchString(orderID) && publicid.Valid(storeID) && identityaccess.ValidActorID(actor.Subject)
}

// A read is bound to the purchasing Customer or current owning Merchant.
// The writer locks both the immutable Order and its current Store authority
// before observing any transition. There is no independent mutable state.
func scopedOrderMode(ctx context.Context, tx *sql.Tx, orderID, storeID string, actor identityaccess.VerifiedActor, lock, operationsAuthorized bool) (FulfillmentMode, error) {
	const scope = "SELECT i.fulfillment_mode FROM orders o JOIN checkout_intents i USING(checkout_id) JOIN stores s ON s.id=i.store_id WHERE o.order_id=$1 AND i.store_id=$2"
	const customerRead = scope + " AND i.actor_id=$3"
	const merchantRead = scope + " AND s.owner_actor_id=$3"
	const merchantWrite = merchantRead + " FOR UPDATE OF o FOR SHARE OF s"
	var query string
	args := []any{orderID, storeID}
	switch {
	case actor.Role == identityaccess.CustomerRole && !lock:
		query = customerRead
		args = append(args, actor.Subject)
	case actor.Role == identityaccess.MerchantRole && !lock:
		query = merchantRead
		args = append(args, actor.Subject)
	case actor.Role == identityaccess.MerchantRole && lock:
		query = merchantWrite
		args = append(args, actor.Subject)
	case actor.Role == identityaccess.OperatorRole && !lock && operationsAuthorized:
		query = scope
	default:
		return "", ErrInvalidCommand
	}
	var mode FulfillmentMode
	err := tx.QueryRowContext(ctx, query, args...).Scan(&mode)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrOrderScope
	}
	return mode, err
}

// Validate the complete currently admitted preparation chain using the same
// transition law as the writer. There are at most three events before a ready
// stage; a fourth row is evidence of unsupported/corrupt history, never a
// successful read. Historical readiness is not permission to mark ready now.
func readPreparationHistory(ctx context.Context, tx *sql.Tx, orderID string, mode FulfillmentMode, operationID string) (Progress, *recordedTransition, error) {
	current := Progress{Mode: mode, Stage: Created, Version: 1}
	if !current.valid() {
		return Progress{}, nil, ErrInvalidProgress
	}
	rows, err := tx.QueryContext(ctx, "SELECT version,stage,acting_actor_id,operation_id,action FROM order_transitions WHERE order_id=$1 ORDER BY version LIMIT 4", orderID)
	if err != nil {
		return Progress{}, nil, err
	}
	defer rows.Close()
	var replay *recordedTransition
	for rows.Next() {
		event := recordedTransition{Progress: Progress{Mode: mode}}
		if err := rows.Scan(&event.Version, &event.Stage, &event.actor, &event.operation, &event.action); err != nil {
			return Progress{}, nil, err
		}
		next, err := current.AdvancePreparation(current.Version, event.action, AdjustmentsResolved)
		if err != nil || next != event.Progress || !identityaccess.ValidActorID(event.actor) || !publicid.ValidOperation(event.operation) {
			return Progress{}, nil, ErrInvalidProgress
		}
		current = next
		if event.operation == operationID {
			replay = &event
		}
	}
	if err := rows.Err(); err != nil {
		return Progress{}, nil, err
	}
	return current, replay, nil
}

// ReadProgress derives the exact durable preparation state for the verified
// purchaser or owning Merchant in a consistent repeatable-read snapshot.
// The enclosing owner transport must verify current Identity before and after
// the transaction. No quote, payment, contact or custody authority is exposed.
func ReadProgress(ctx context.Context, tx *sql.Tx, schema, orderID, storeID string, actor identityaccess.VerifiedActor) (Progress, error) {
	if actor.Role != identityaccess.CustomerRole && actor.Role != identityaccess.MerchantRole {
		return Progress{}, ErrInvalidCommand
	}
	return readPreparationProgress(ctx, tx, schema, orderID, storeID, actor, false)
}

func readPreparationProgress(ctx context.Context, tx *sql.Tx, schema, orderID, storeID string, actor identityaccess.VerifiedActor, opsAuthorized bool) (Progress, error) {
	if !validOrderSelector(orderID, storeID, actor) {
		return Progress{}, ErrInvalidCommand
	}
	if err := bindOrderTransaction(ctx, tx, schema, false); err != nil {
		return Progress{}, err
	}
	mode, err := scopedOrderMode(ctx, tx, orderID, storeID, actor, false, opsAuthorized)
	if err != nil {
		return Progress{}, err
	}
	progress, _, err := readPreparationHistory(ctx, tx, orderID, mode, "")
	return progress, err
}

// RecordPreparation is the single transactional preparation persistence seam.
// The caller must verify current Identity before the transaction and again
// before commit, and derive current adjustment readiness from owner facts.
// No serving writes are granted until actual confirmation and admission exist.
func RecordPreparation(ctx context.Context, tx *sql.Tx, schema, orderID, storeID, operationID string, actor identityaccess.VerifiedActor, expected int64, action PreparationAction, readiness AdjustmentReadiness) (PreparationReceipt, error) {
	if !validOrderSelector(orderID, storeID, actor) || actor.Role != identityaccess.MerchantRole ||
		!publicid.ValidOperation(operationID) || !jsonwire.ValidVersion(expected) {
		return PreparationReceipt{}, ErrInvalidCommand
	}
	if err := bindOrderTransaction(ctx, tx, schema, true); err != nil {
		return PreparationReceipt{}, err
	}
	mode, err := scopedOrderMode(ctx, tx, orderID, storeID, actor, true, false)
	if err != nil {
		return PreparationReceipt{}, err
	}
	current, prior, err := readPreparationHistory(ctx, tx, orderID, mode, operationID)
	if err != nil {
		return PreparationReceipt{}, err
	}
	if prior != nil {
		if prior.actor != actor.Subject || prior.action != action || prior.Version-1 != expected {
			return PreparationReceipt{}, ErrOperationConflict
		}
		return PreparationReceipt{Progress: prior.Progress, Replay: true}, nil
	}
	next, err := current.AdvancePreparation(expected, action, readiness)
	if err != nil {
		return PreparationReceipt{}, err
	}
	_, err = tx.ExecContext(ctx, "INSERT INTO order_transitions (order_id,version,acting_actor_id,operation_id,action,stage) VALUES ($1,$2,$3,$4,$5,$6)", orderID, next.Version, actor.Subject, operationID, action, next.Stage)
	if err != nil {
		return PreparationReceipt{}, err
	}
	return PreparationReceipt{Progress: next}, nil
}
