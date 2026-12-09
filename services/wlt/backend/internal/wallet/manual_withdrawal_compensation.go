package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"github.com/lib/pq"
)

const (
	manualWithdrawalMaxBody = 2048

	manualWithdrawalReadSQL = `
		SELECT withdrawal_id, customer_actor_id, amount_yer::text, currency, current_stage, statement_reference
		FROM wlt.customer_manual_withdrawal_status
		WHERE withdrawal_id = $1 LIMIT 2`

	manualWithdrawalCommandSQL = `
		SELECT wlt.record_customer_manual_withdrawal_event($1, $2, $3, $4, $5::bigint, $6, $7, $8)`

	orderRefundCompensationsReadSQL = `
		SELECT adjustment_id, order_id, order_line_id, customer_actor_id,
		       original_line_amount_yer::text, compensated_amount_yer::text, currency
		FROM wlt.order_refund_compensation_readback
		WHERE order_id = $1
		ORDER BY recorded_at ASC, adjustment_id ASC`

	orderRefundCompensationCommandSQL = `
		SELECT wlt.record_order_refund_compensation($1, $2, $3, $4, $5::bigint, $6::bigint, $7, $8)`
)

var (
	errManualCmdInvalid      = errors.New("invalid manual withdrawal or compensation command")
	errManualCmdUnauthorized = errors.New("unauthorized manual withdrawal or compensation command")
	errManualCmdForbidden    = errors.New("forbidden manual withdrawal or compensation command")
	errWithdrawalConflict    = errors.New("manual withdrawal conflict")
	errWithdrawalUnconfirmed = errors.New("manual withdrawal unconfirmed")
	errCompensationConflict  = errors.New("order refund compensation conflict")
	errCompensationUnconf    = errors.New("order refund compensation unconfirmed")
)

type customerManualWithdrawalStatus struct {
	WithdrawalID       string  `json:"withdrawalId"`
	CustomerActorID    string  `json:"customerActorId"`
	AmountYer          string  `json:"amountYer"`
	Currency           string  `json:"currency"`
	CurrentStage       string  `json:"currentStage"`
	StatementReference *string `json:"statementReference"`
}

type customerManualWithdrawalReadback struct {
	WithdrawalID string                          `json:"withdrawalId"`
	Withdrawal   *customerManualWithdrawalStatus `json:"withdrawal"`
}

type customerManualWithdrawalEventCommand struct {
	WithdrawalID       string
	OperationID        string
	Stage              string
	CustomerActorID    string
	AmountYer          int64
	AmountYerText      string
	StatementReference *string
	Reason             string
}

type customerManualWithdrawalEventReceipt struct {
	WithdrawalID    string `json:"withdrawalId"`
	Stage           string `json:"stage"`
	OperationID     string `json:"operationId"`
	CustomerActorID string `json:"customerActorId"`
	AmountYer       string `json:"amountYer"`
	Currency        string `json:"currency"`
	State           string `json:"state"`
}

type orderRefundCompensationItem struct {
	AdjustmentID          string `json:"adjustmentId"`
	OrderID               string `json:"orderId"`
	OrderLineID           string `json:"orderLineId"`
	CustomerActorID       string `json:"customerActorId"`
	OriginalLineAmountYer string `json:"originalLineAmountYer"`
	CompensatedAmountYer  string `json:"compensatedAmountYer"`
	Currency              string `json:"currency"`
}

type orderRefundCompensationsReadback struct {
	OrderID string                        `json:"orderId"`
	Items   []orderRefundCompensationItem `json:"items"`
}

type orderRefundCompensationCommand struct {
	OrderID               string
	AdjustmentID          string
	OrderLineID           string
	CustomerActorID       string
	OriginalLineAmountYer int64
	CompensatedAmountYer  int64
	CompensatedText       string
	Reason                string
}

type orderRefundCompensationReceipt struct {
	AdjustmentID         string `json:"adjustmentId"`
	OrderID              string `json:"orderId"`
	OrderLineID          string `json:"orderLineId"`
	CustomerActorID      string `json:"customerActorId"`
	CompensatedAmountYer string `json:"compensatedAmountYer"`
	Currency             string `json:"currency"`
	State                string `json:"state"`
}

func validWithdrawalStage(v string) bool {
	return v == "REQUESTED" || v == "APPROVED_HELD" || v == "RECONCILED_COMPLETED" || v == "REJECTED"
}

func validBoundedSingleLineText(v string, minRunes, maxRunes int) bool {
	if strings.TrimSpace(v) != v {
		return false
	}
	count := utf8.RuneCountInString(v)
	if count < minRunes || count > maxRunes {
		return false
	}
	for _, r := range v {
		if r <= 0x1f || (r >= 0x7f && r <= 0x9f) {
			return false
		}
	}
	return true
}

func readCustomerManualWithdrawal(ctx context.Context, tx *sql.Tx, withdrawalID string) (customerManualWithdrawalReadback, error) {
	var item customerManualWithdrawalStatus
	var stmtRef sql.NullString
	err := scanUniqueOwnerRow(ctx, tx, manualWithdrawalReadSQL, []any{withdrawalID},
		&item.WithdrawalID, &item.CustomerActorID, &item.AmountYer,
		&item.Currency, &item.CurrentStage, &stmtRef,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return customerManualWithdrawalReadback{WithdrawalID: withdrawalID, Withdrawal: nil}, nil
	}
	if err != nil {
		return customerManualWithdrawalReadback{}, err
	}
	if stmtRef.Valid {
		v := stmtRef.String
		item.StatementReference = &v
	}
	return customerManualWithdrawalReadback{WithdrawalID: withdrawalID, Withdrawal: &item}, nil
}

func recordCustomerManualWithdrawalEvent(
	ctx context.Context, db *sql.DB, identity identityReader, auth string, cmd customerManualWithdrawalEventCommand,
) (customerManualWithdrawalEventReceipt, time.Time, error) {
	actor, status := identity.readOperation(ctx, auth, "operator", "recordOperatorCustomerManualWithdrawalEvent")
	if status == http.StatusUnauthorized {
		return customerManualWithdrawalEventReceipt{}, time.Time{}, errManualCmdUnauthorized
	}
	if status == http.StatusForbidden {
		return customerManualWithdrawalEventReceipt{}, time.Time{}, errManualCmdForbidden
	}
	if status != http.StatusOK {
		return customerManualWithdrawalEventReceipt{}, time.Time{}, errWithdrawalUnconfirmed
	}
	tx, err := beginAdmittedDatabaseTransaction(ctx, db, false, RuntimeAdmissionSQL)
	if err != nil {
		return customerManualWithdrawalEventReceipt{}, time.Time{}, errWithdrawalUnconfirmed
	}
	defer tx.Rollback()
	var stmtArg any
	if cmd.StatementReference != nil {
		stmtArg = *cmd.StatementReference
	}
	var state string
	err = tx.QueryRowContext(ctx, manualWithdrawalCommandSQL,
		cmd.WithdrawalID, cmd.Stage, cmd.OperationID, cmd.CustomerActorID,
		cmd.AmountYer, actor.ActorID, stmtArg, cmd.Reason,
	).Scan(&state)
	if err != nil {
		var pqErr *pq.Error
		if errors.As(err, &pqErr) && (pqErr.Code == "23505" || pqErr.Code == "23514") {
			return customerManualWithdrawalEventReceipt{}, actor.Expires, errWithdrawalConflict
		}
		return customerManualWithdrawalEventReceipt{}, time.Time{}, errWithdrawalUnconfirmed
	}
	if state != "RECORDED" && state != "REPLAYED" {
		return customerManualWithdrawalEventReceipt{}, time.Time{}, errWithdrawalUnconfirmed
	}
	expires := actor.Expires
	err = commitFinancialTransaction(ctx, actor, func(checkCtx context.Context) error {
		after, afterStatus := identity.readOperation(checkCtx, auth, "operator", "recordOperatorCustomerManualWithdrawalEvent")
		if afterStatus == http.StatusUnauthorized {
			return errManualCmdUnauthorized
		}
		if afterStatus == http.StatusForbidden || (afterStatus == http.StatusOK && after.ActorID != actor.ActorID) {
			return errManualCmdForbidden
		}
		if afterStatus != http.StatusOK {
			return errWithdrawalUnconfirmed
		}
		if after.Expires.Before(expires) {
			expires = after.Expires
		}
		return verifyDatabaseAdmission(checkCtx, tx, RuntimeAdmissionSQL)
	}, tx.Commit)
	if err != nil {
		return customerManualWithdrawalEventReceipt{}, time.Time{}, err
	}
	return customerManualWithdrawalEventReceipt{
		WithdrawalID:    cmd.WithdrawalID,
		Stage:           cmd.Stage,
		OperationID:     cmd.OperationID,
		CustomerActorID: cmd.CustomerActorID,
		AmountYer:       cmd.AmountYerText,
		Currency:        "YER",
		State:           state,
	}, expires, nil
}

func listOrderRefundCompensations(ctx context.Context, tx *sql.Tx, orderID string) (orderRefundCompensationsReadback, error) {
	rows, err := tx.QueryContext(ctx, orderRefundCompensationsReadSQL, orderID)
	if err != nil {
		return orderRefundCompensationsReadback{}, err
	}
	defer rows.Close()
	items := []orderRefundCompensationItem{}
	for rows.Next() {
		var item orderRefundCompensationItem
		if err := rows.Scan(
			&item.AdjustmentID, &item.OrderID, &item.OrderLineID, &item.CustomerActorID,
			&item.OriginalLineAmountYer, &item.CompensatedAmountYer, &item.Currency,
		); err != nil {
			return orderRefundCompensationsReadback{}, err
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return orderRefundCompensationsReadback{}, err
	}
	return orderRefundCompensationsReadback{OrderID: orderID, Items: items}, nil
}

func recordOrderRefundCompensation(
	ctx context.Context, db *sql.DB, identity identityReader, auth string, cmd orderRefundCompensationCommand,
) (orderRefundCompensationReceipt, time.Time, error) {
	actor, status := identity.readOperation(ctx, auth, "operator", "recordOperatorOrderRefundCompensation")
	if status == http.StatusUnauthorized {
		return orderRefundCompensationReceipt{}, time.Time{}, errManualCmdUnauthorized
	}
	if status == http.StatusForbidden {
		return orderRefundCompensationReceipt{}, time.Time{}, errManualCmdForbidden
	}
	if status != http.StatusOK {
		return orderRefundCompensationReceipt{}, time.Time{}, errCompensationUnconf
	}
	tx, err := beginAdmittedDatabaseTransaction(ctx, db, false, RuntimeAdmissionSQL)
	if err != nil {
		return orderRefundCompensationReceipt{}, time.Time{}, errCompensationUnconf
	}
	defer tx.Rollback()
	var state string
	err = tx.QueryRowContext(ctx, orderRefundCompensationCommandSQL,
		cmd.AdjustmentID, cmd.OrderID, cmd.OrderLineID, cmd.CustomerActorID,
		cmd.OriginalLineAmountYer, cmd.CompensatedAmountYer, actor.ActorID, cmd.Reason,
	).Scan(&state)
	if err != nil {
		var pqErr *pq.Error
		if errors.As(err, &pqErr) && (pqErr.Code == "23505" || pqErr.Code == "23514") {
			return orderRefundCompensationReceipt{}, actor.Expires, errCompensationConflict
		}
		return orderRefundCompensationReceipt{}, time.Time{}, errCompensationUnconf
	}
	if state != "RECORDED" && state != "REPLAYED" {
		return orderRefundCompensationReceipt{}, time.Time{}, errCompensationUnconf
	}
	expires := actor.Expires
	err = commitFinancialTransaction(ctx, actor, func(checkCtx context.Context) error {
		after, afterStatus := identity.readOperation(checkCtx, auth, "operator", "recordOperatorOrderRefundCompensation")
		if afterStatus == http.StatusUnauthorized {
			return errManualCmdUnauthorized
		}
		if afterStatus == http.StatusForbidden || (afterStatus == http.StatusOK && after.ActorID != actor.ActorID) {
			return errManualCmdForbidden
		}
		if afterStatus != http.StatusOK {
			return errCompensationUnconf
		}
		if after.Expires.Before(expires) {
			expires = after.Expires
		}
		return verifyDatabaseAdmission(checkCtx, tx, RuntimeAdmissionSQL)
	}, tx.Commit)
	if err != nil {
		return orderRefundCompensationReceipt{}, time.Time{}, err
	}
	return orderRefundCompensationReceipt{
		AdjustmentID:         cmd.AdjustmentID,
		OrderID:              cmd.OrderID,
		OrderLineID:          cmd.OrderLineID,
		CustomerActorID:      cmd.CustomerActorID,
		CompensatedAmountYer: cmd.CompensatedText,
		Currency:             "YER",
		State:                state,
	}, expires, nil
}

func mountManualWithdrawalCompensationRoutes(
	mux *walletRoutes,
	identity identityReader,
	readWithdrawal func(context.Context, string) (customerManualWithdrawalReadback, error),
	recordWithdrawal func(context.Context, string, customerManualWithdrawalEventCommand) (customerManualWithdrawalEventReceipt, time.Time, error),
	readCompensations func(context.Context, string) (orderRefundCompensationsReadback, error),
	recordCompensation func(context.Context, string, orderRefundCompensationCommand) (orderRefundCompensationReceipt, time.Time, error),
) {
	mux.mountBrowser("GET /v1/operators/withdrawals/{withdrawalId}", browserOperator, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		withdrawalID := r.PathValue("withdrawalId")
		if !financialdomain.ValidID(withdrawalID) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "operator", "getOperatorCustomerManualWithdrawal")
		}, func(ctx context.Context, _ string) (any, error) {
			if readWithdrawal == nil {
				return nil, errors.New("withdrawal reader unavailable")
			}
			return readWithdrawal(ctx, withdrawalID)
		})
	})

	mux.mountBrowser("POST /v1/operators/withdrawals/{withdrawalId}/events", browserOperator, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		withdrawalID := r.PathValue("withdrawalId")
		if !financialdomain.ValidID(withdrawalID) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		auth, admitted := admitAuthorization(r.Header)
		if !admitted {
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		var wire struct {
			OperationID        string  `json:"operationId"`
			Stage              string  `json:"stage"`
			CustomerActorID    string  `json:"customerActorId"`
			AmountYer          string  `json:"amountYer"`
			StatementReference *string `json:"statementReference"`
			Reason             string  `json:"reason"`
		}
		if !decodeWalletJSONCommand(ctx, w, r, manualWithdrawalMaxBody, &wire) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		amount, ok := financialdomain.ParseInt64YER(wire.AmountYer)
		reason := strings.TrimSpace(wire.Reason)
		if !ok || amount <= 0 || !financialdomain.ValidID(wire.OperationID) || !validWithdrawalStage(wire.Stage) || !validActorID(wire.CustomerActorID) || !validBoundedSingleLineText(reason, 1, 300) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		var stmtRef *string
		if wire.Stage == "RECONCILED_COMPLETED" {
			if wire.StatementReference == nil {
				failure(w, http.StatusBadRequest, "INVALID_REQUEST")
				return
			}
			ref := strings.TrimSpace(*wire.StatementReference)
			if !validBoundedSingleLineText(ref, 4, 128) {
				failure(w, http.StatusBadRequest, "INVALID_REQUEST")
				return
			}
			stmtRef = &ref
		} else if wire.StatementReference != nil {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if recordWithdrawal == nil {
			failure(w, http.StatusServiceUnavailable, "WITHDRAWAL_UNCONFIRMED")
			return
		}
		cmd := customerManualWithdrawalEventCommand{
			WithdrawalID:       withdrawalID,
			OperationID:        wire.OperationID,
			Stage:              wire.Stage,
			CustomerActorID:    wire.CustomerActorID,
			AmountYer:          amount,
			AmountYerText:      wire.AmountYer,
			StatementReference: stmtRef,
			Reason:             reason,
		}
		receipt, expires, err := recordWithdrawal(ctx, auth, cmd)
		switch {
		case err == nil:
			reply(w, http.StatusOK, receipt, "WITHDRAWAL_UNCONFIRMED", ctx, expires)
		case errors.Is(err, errManualCmdInvalid):
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
		case errors.Is(err, errManualCmdUnauthorized):
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		case errors.Is(err, errManualCmdForbidden):
			failure(w, http.StatusForbidden, "FORBIDDEN")
		case errors.Is(err, errWithdrawalConflict):
			reply(w, http.StatusConflict, map[string]string{"error": "WITHDRAWAL_CONFLICT"}, "WITHDRAWAL_UNCONFIRMED", ctx, expires)
		default:
			failure(w, http.StatusServiceUnavailable, "WITHDRAWAL_UNCONFIRMED")
		}
	})

	mux.mountBrowser("GET /v1/operators/orders/{orderId}/refund-compensations", browserOperator, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		orderID := r.PathValue("orderId")
		if !financialdomain.ValidID(orderID) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "operator", "listOperatorOrderRefundCompensations")
		}, func(ctx context.Context, _ string) (any, error) {
			if readCompensations == nil {
				return nil, errors.New("compensation reader unavailable")
			}
			return readCompensations(ctx, orderID)
		})
	})

	mux.mountBrowser("POST /v1/operators/orders/{orderId}/refund-compensations", browserOperator, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		orderID := r.PathValue("orderId")
		if !financialdomain.ValidID(orderID) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		auth, admitted := admitAuthorization(r.Header)
		if !admitted {
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		var wire struct {
			AdjustmentID          string `json:"adjustmentId"`
			OrderLineID           string `json:"orderLineId"`
			CustomerActorID       string `json:"customerActorId"`
			OriginalLineAmountYer string `json:"originalLineAmountYer"`
			CompensatedAmountYer  string `json:"compensatedAmountYer"`
			Reason                string `json:"reason"`
		}
		if !decodeWalletJSONCommand(ctx, w, r, manualWithdrawalMaxBody, &wire) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		lineAmt, ok1 := financialdomain.ParseInt64YER(wire.OriginalLineAmountYer)
		compAmt, ok2 := financialdomain.ParseInt64YER(wire.CompensatedAmountYer)
		reason := strings.TrimSpace(wire.Reason)
		if !ok1 || !ok2 || lineAmt <= 0 || compAmt <= 0 || compAmt > lineAmt ||
			!financialdomain.ValidID(wire.AdjustmentID) || !financialdomain.ValidID(wire.OrderLineID) ||
			!validActorID(wire.CustomerActorID) || !validBoundedSingleLineText(reason, 1, 300) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if recordCompensation == nil {
			failure(w, http.StatusServiceUnavailable, "COMPENSATION_UNCONFIRMED")
			return
		}
		cmd := orderRefundCompensationCommand{
			OrderID:               orderID,
			AdjustmentID:          wire.AdjustmentID,
			OrderLineID:           wire.OrderLineID,
			CustomerActorID:       wire.CustomerActorID,
			OriginalLineAmountYer: lineAmt,
			CompensatedAmountYer:  compAmt,
			CompensatedText:       wire.CompensatedAmountYer,
			Reason:                reason,
		}
		receipt, expires, err := recordCompensation(ctx, auth, cmd)
		switch {
		case err == nil:
			reply(w, http.StatusOK, receipt, "COMPENSATION_UNCONFIRMED", ctx, expires)
		case errors.Is(err, errManualCmdInvalid):
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
		case errors.Is(err, errManualCmdUnauthorized):
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		case errors.Is(err, errManualCmdForbidden):
			failure(w, http.StatusForbidden, "FORBIDDEN")
		case errors.Is(err, errCompensationConflict):
			reply(w, http.StatusConflict, map[string]string{"error": "COMPENSATION_CONFLICT"}, "COMPENSATION_UNCONFIRMED", ctx, expires)
		default:
			failure(w, http.StatusServiceUnavailable, "COMPENSATION_UNCONFIRMED")
		}
	})
}
