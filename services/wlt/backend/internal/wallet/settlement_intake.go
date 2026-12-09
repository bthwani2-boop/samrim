package wallet

import (
	"context"
	"database/sql"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"github.com/lib/pq"
	"net/http"
	"time"
)

const settlementIntakeMaxBody = 1024

var (
	errIntakeInvalid      = errors.New("invalid settlement intake")
	errIntakeUnauthorized = errors.New("unauthorized settlement intake")
	errIntakeForbidden    = errors.New("forbidden settlement intake")
	errIntakeConflict     = errors.New("conflicting settlement intake")
	errIntakeUnconfirmed  = errors.New("unconfirmed settlement intake")
)

type captainSettlementIntakeReader func(context.Context, string) (captainSettlementIntakeReadback, error)
type captainSettlementIntakeRecorder func(context.Context, string, captainSettlementIntakeCommand) (captainSettlementIntakeReceipt, time.Time, error)

type captainSettlementIntake struct {
	IntakeID           string  `json:"intakeId"`
	OperationID        string  `json:"operationId"`
	RequestedAmountYER string  `json:"requestedAmountYer"`
	Currency           string  `json:"currency"`
	DestinationID      *string `json:"destinationId"`
	IntakeState        string  `json:"intakeState"`
}

type captainSettlementIntakeReadback struct {
	ActorID string                   `json:"actorId"`
	Intake  *captainSettlementIntake `json:"intake"`
}

type captainSettlementIntakeCommand struct {
	OperationID        string
	RequestedAmountYER string
}

type captainSettlementIntakeReceipt struct {
	ActorID            string `json:"actorId"`
	IntakeID           string `json:"intakeId"`
	OperationID        string `json:"operationId"`
	RequestedAmountYER string `json:"requestedAmountYer"`
	Currency           string `json:"currency"`
	State              string `json:"state"`
}

func (r captainSettlementIntakeReadback) validFor(actor string) bool {
	if !validActorID(actor) || r.ActorID != actor {
		return false
	}
	if r.Intake == nil {
		return true
	}
	i := r.Intake
	amount, ok := financialdomain.ParseInt64YER(i.RequestedAmountYER)
	if !ok || amount <= 0 || !financialdomain.ValidID(i.IntakeID) || !financialdomain.ValidID(i.OperationID) || i.Currency != "YER" {
		return false
	}
	if i.DestinationID == nil {
		return i.IntakeState == "FINANCE_REVIEW_REQUEST"
	}
	return financialdomain.ValidID(*i.DestinationID) && i.IntakeState == "READY_FOR_PAYOUT"
}

func (c captainSettlementIntakeCommand) parseAmount() (int64, bool) {
	if !financialdomain.ValidID(c.OperationID) {
		return 0, false
	}
	amount, ok := financialdomain.ParseInt64YER(c.RequestedAmountYER)
	return amount, ok && amount > 0
}

func readCaptainSettlementIntake(ctx context.Context, tx *sql.Tx, actor string) (captainSettlementIntakeReadback, error) {
	result := captainSettlementIntakeReadback{ActorID: actor}
	var item captainSettlementIntake
	var dest sql.NullString
	err := scanUniqueOwnerRow(ctx, tx,
		`SELECT intake_id, operation_id, requested_amount_yer::text, currency, destination_id, intake_state
		 FROM wlt.latest_settlement_intakes
		 WHERE beneficiary_actor_id=$1 AND beneficiary_role='captain' LIMIT 2`,
		[]any{actor},
		&item.IntakeID, &item.OperationID, &item.RequestedAmountYER, &item.Currency, &dest, &item.IntakeState)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	if dest.Valid {
		v := dest.String
		item.DestinationID = &v
	}
	result.Intake = &item
	return result, nil
}

func recordCaptainSettlementIntake(ctx context.Context, db *sql.DB, identity identityReader, auth string, cmd captainSettlementIntakeCommand) (captainSettlementIntakeReceipt, time.Time, error) {
	amount, ok := cmd.parseAmount()
	if !ok {
		return captainSettlementIntakeReceipt{}, time.Time{}, errIntakeInvalid
	}
	actor, status := identity.readOperation(ctx, auth, "captain", "recordCurrentCaptainSettlementIntake")
	if status != http.StatusOK {
		switch status {
		case http.StatusUnauthorized:
			return captainSettlementIntakeReceipt{}, time.Time{}, errIntakeUnauthorized
		case http.StatusForbidden:
			return captainSettlementIntakeReceipt{}, time.Time{}, errIntakeForbidden
		default:
			return captainSettlementIntakeReceipt{}, time.Time{}, errIntakeUnconfirmed
		}
	}
	tx, err := beginAdmittedDatabaseTransaction(ctx, db, false, RuntimeAdmissionSQL)
	if err != nil {
		return captainSettlementIntakeReceipt{}, time.Time{}, errIntakeUnconfirmed
	}
	defer tx.Rollback()

	var state string
	err = scanUniqueOwnerRow(ctx, tx,
		`SELECT wlt.record_settlement_intake($1,$2,$3,'captain',NULL,$4)`,
		[]any{cmd.OperationID, cmd.OperationID, actor.ActorID, amount},
		&state)
	if err != nil {
		var pqErr *pq.Error
		if errors.As(err, &pqErr) && (string(pqErr.Code) == "23505" || string(pqErr.Code) == "23514") {
			return captainSettlementIntakeReceipt{}, actor.Expires, errIntakeConflict
		}
		return captainSettlementIntakeReceipt{}, time.Time{}, errIntakeUnconfirmed
	}
	if state != "RECORDED" && state != "REPLAYED" {
		return captainSettlementIntakeReceipt{}, time.Time{}, errIntakeUnconfirmed
	}
	expires := actor.Expires
	err = commitFinancialTransaction(ctx, actor, func(checkCtx context.Context) error {
		after, afterStatus := identity.readOperation(checkCtx, auth, "captain", "recordCurrentCaptainSettlementIntake")
		if afterStatus == http.StatusUnauthorized {
			return errIntakeUnauthorized
		}
		if afterStatus == http.StatusForbidden || (afterStatus == http.StatusOK && after.ActorID != actor.ActorID) {
			return errIntakeForbidden
		}
		if afterStatus != http.StatusOK {
			return errIntakeUnconfirmed
		}
		if after.Expires.Before(expires) {
			expires = after.Expires
		}
		return verifyDatabaseAdmission(checkCtx, tx, RuntimeAdmissionSQL)
	}, tx.Commit)
	if err != nil {
		return captainSettlementIntakeReceipt{}, time.Time{}, err
	}
	return captainSettlementIntakeReceipt{
		ActorID:            actor.ActorID,
		IntakeID:           cmd.OperationID,
		OperationID:        cmd.OperationID,
		RequestedAmountYER: cmd.RequestedAmountYER,
		Currency:           "YER",
		State:              state,
	}, expires, nil
}

func mountCaptainSettlementIntakeRoutes(mux *walletRoutes, identity identityReader, reader captainSettlementIntakeReader, recorder captainSettlementIntakeRecorder) {
	mux.mountBrowser("GET /v1/captains/me/settlement-intake", browserCaptain, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "captain", "getCurrentCaptainSettlementIntake")
		}, func(ctx context.Context, actorID string) (any, error) {
			if reader == nil {
				return nil, errors.New("intake reader unavailable")
			}
			res, err := reader(ctx, actorID)
			if err != nil || !res.validFor(actorID) {
				return nil, errors.New("invalid captain settlement intake readback")
			}
			return res, nil
		})
	})
	mux.mountBrowser("POST /v1/captains/me/settlement-intake", browserCaptain, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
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
			OperationID        string `json:"operationId"`
			RequestedAmountYER string `json:"requestedAmountYer"`
		}
		if !decodeWalletJSONCommand(ctx, w, r, settlementIntakeMaxBody, &wire) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		cmd := captainSettlementIntakeCommand{OperationID: wire.OperationID, RequestedAmountYER: wire.RequestedAmountYER}
		if _, ok := cmd.parseAmount(); !ok {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if recorder == nil {
			failure(w, http.StatusServiceUnavailable, "INTAKE_UNCONFIRMED")
			return
		}
		receipt, expires, err := recorder(ctx, auth, cmd)
		switch {
		case err == nil:
			reply(w, http.StatusOK, receipt, "INTAKE_UNCONFIRMED", ctx, expires)
		case errors.Is(err, errIntakeInvalid):
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
		case errors.Is(err, errIntakeUnauthorized):
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		case errors.Is(err, errIntakeForbidden):
			failure(w, http.StatusForbidden, "FORBIDDEN")
		case errors.Is(err, errIntakeConflict):
			reply(w, http.StatusConflict, map[string]string{"error": "INTAKE_CONFLICT"}, "INTAKE_UNCONFIRMED", ctx, expires)
		default:
			failure(w, http.StatusServiceUnavailable, "INTAKE_UNCONFIRMED")
		}
	})
}
