package wallet

import (
	"context"
	"database/sql"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"github.com/lib/pq"
	"net/http"
	"regexp"
	"time"
)

const beneficiaryDestinationMaxBody = 4096

var providerIDPattern = regexp.MustCompile(`^[a-z0-9-]{2,64}$`)

var (
	errDestinationInvalid      = errors.New("invalid beneficiary destination")
	errDestinationUnauthorized = errors.New("unauthorized beneficiary destination")
	errDestinationForbidden    = errors.New("forbidden beneficiary destination")
	errDestinationConflict     = errors.New("conflicting beneficiary destination")
	errDestinationUnconfirmed  = errors.New("unconfirmed beneficiary destination")
)

type beneficiaryDestinationReader func(context.Context, string, string) (beneficiaryDestinationReadback, error)
type beneficiaryDestinationRecorder func(context.Context, string, beneficiaryDestinationCommand) (beneficiaryDestinationReceipt, time.Time, error)

type beneficiaryDestination struct {
	DestinationID       string `json:"destinationId"`
	ProviderID          string `json:"providerId"`
	IdentifierType      string `json:"identifierType"`
	ReceivingIdentifier string `json:"receivingIdentifier"`
	OfficialName        string `json:"officialName"`
	Status              string `json:"status"`
}

type beneficiaryDestinationReadback struct {
	ActorID         string                  `json:"actorId"`
	BeneficiaryRole string                  `json:"beneficiaryRole"`
	Destination     *beneficiaryDestination `json:"destination"`
}

type beneficiaryDestinationCommand struct {
	ActorID             string
	BeneficiaryRole     string
	OperationID         string
	ProviderID          string
	IdentifierType      string
	ReceivingIdentifier string
	OfficialName        string
	Status              string
	Reason              string
}

type beneficiaryDestinationReceipt struct {
	ActorID         string `json:"actorId"`
	BeneficiaryRole string `json:"beneficiaryRole"`
	DestinationID   string `json:"destinationId"`
	OperationID     string `json:"operationId"`
	Status          string `json:"status"`
	State           string `json:"state"`
}

func validBeneficiaryRole(role string) bool {
	return role == "merchant" || role == "captain"
}

func validDestinationFields(provider, idType, identifier, officialName, status string) bool {
	return providerIDPattern.MatchString(provider) &&
		(idType == "PHONE" || idType == "ACCOUNT" || idType == "WALLET_ID") &&
		validBoundedText(identifier, 4, 128) &&
		validBoundedText(officialName, 2, 160) &&
		(status == "VERIFIED" || status == "REVOKED")
}

func (r beneficiaryDestinationReadback) validFor(actor, role string) bool {
	if !validActorID(actor) || !validBeneficiaryRole(role) ||
		r.ActorID != actor || r.BeneficiaryRole != role {
		return false
	}
	if r.Destination == nil {
		return true
	}
	d := r.Destination
	return financialdomain.ValidID(d.DestinationID) &&
		validDestinationFields(d.ProviderID, d.IdentifierType, d.ReceivingIdentifier, d.OfficialName, d.Status)
}

func (c beneficiaryDestinationCommand) valid() bool {
	return validActorID(c.ActorID) && validBeneficiaryRole(c.BeneficiaryRole) &&
		financialdomain.ValidID(c.OperationID) &&
		validDestinationFields(c.ProviderID, c.IdentifierType, c.ReceivingIdentifier, c.OfficialName, c.Status) &&
		validBoundedText(c.Reason, 1, 300)
}

func readBeneficiaryDestination(ctx context.Context, tx *sql.Tx, actor, role string) (beneficiaryDestinationReadback, error) {
	result := beneficiaryDestinationReadback{ActorID: actor, BeneficiaryRole: role}
	var d beneficiaryDestination
	err := scanUniqueOwnerRow(ctx, tx,
		`SELECT destination_id, provider_id, identifier_type, receiving_identifier, official_name, status
		 FROM wlt.current_beneficiary_destinations
		 WHERE beneficiary_actor_id=$1 AND beneficiary_role=$2 LIMIT 2`,
		[]any{actor, role},
		&d.DestinationID, &d.ProviderID, &d.IdentifierType, &d.ReceivingIdentifier, &d.OfficialName, &d.Status)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	result.Destination = &d
	return result, nil
}

func verifyFinanceDestinationOperator(ctx context.Context, identity identityReader, auth, operation string) (principal, int) {
	if !validOwnerGrant(auth) {
		return identity.finance(ctx, auth)
	}
	var finance struct {
		identityPrincipalReceipt
		Permission string `json:"permission"`
	}
	status, err := identity.readGrant(ctx, auth, operation, &finance, identityFinanceDocument)
	if err != nil {
		return principal{}, http.StatusServiceUnavailable
	}
	if status != http.StatusOK {
		return principal{}, status
	}
	actor, valid := finance.admit(ctx)
	if !valid || actor.Role != "operator" || finance.Permission != "finance" {
		return principal{}, http.StatusServiceUnavailable
	}
	return actor, http.StatusOK
}

func recordBeneficiaryDestination(ctx context.Context, db *sql.DB, identity identityReader, auth string, cmd beneficiaryDestinationCommand) (beneficiaryDestinationReceipt, time.Time, error) {
	if !cmd.valid() {
		return beneficiaryDestinationReceipt{}, time.Time{}, errDestinationInvalid
	}
	actor, status := verifyFinanceDestinationOperator(ctx, identity, auth, "recordOperatorBeneficiaryDestination")
	if status != http.StatusOK {
		switch status {
		case http.StatusUnauthorized:
			return beneficiaryDestinationReceipt{}, time.Time{}, errDestinationUnauthorized
		case http.StatusForbidden:
			return beneficiaryDestinationReceipt{}, time.Time{}, errDestinationForbidden
		default:
			return beneficiaryDestinationReceipt{}, time.Time{}, errDestinationUnconfirmed
		}
	}
	tx, err := beginAdmittedDatabaseTransaction(ctx, db, false, RuntimeAdmissionSQL)
	if err != nil {
		return beneficiaryDestinationReceipt{}, time.Time{}, errDestinationUnconfirmed
	}
	defer tx.Rollback()

	var state string
	err = scanUniqueOwnerRow(ctx, tx,
		`SELECT wlt.record_beneficiary_destination($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
		[]any{cmd.OperationID, cmd.OperationID, cmd.ActorID, cmd.BeneficiaryRole, cmd.ProviderID, cmd.IdentifierType, cmd.ReceivingIdentifier, cmd.OfficialName, cmd.Status, actor.ActorID, cmd.Reason},
		&state)
	if err != nil {
		var pqErr *pq.Error
		if errors.As(err, &pqErr) && (string(pqErr.Code) == "23505" || string(pqErr.Code) == "23514") {
			return beneficiaryDestinationReceipt{}, actor.Expires, errDestinationConflict
		}
		return beneficiaryDestinationReceipt{}, time.Time{}, errDestinationUnconfirmed
	}
	if state != "RECORDED" && state != "REPLAYED" {
		return beneficiaryDestinationReceipt{}, time.Time{}, errDestinationUnconfirmed
	}
	expires := actor.Expires
	err = commitFinancialTransaction(ctx, actor, func(checkCtx context.Context) error {
		afterActor, afterStatus := verifyFinanceDestinationOperator(checkCtx, identity, auth, "recordOperatorBeneficiaryDestination")
		if afterStatus == http.StatusUnauthorized {
			return errDestinationUnauthorized
		}
		if afterStatus == http.StatusForbidden || (afterStatus == http.StatusOK && afterActor.ActorID != actor.ActorID) {
			return errDestinationForbidden
		}
		if afterStatus != http.StatusOK {
			return errDestinationUnconfirmed
		}
		if afterActor.Expires.Before(expires) {
			expires = afterActor.Expires
		}
		return verifyDatabaseAdmission(checkCtx, tx, RuntimeAdmissionSQL)
	}, tx.Commit)
	if err != nil {
		return beneficiaryDestinationReceipt{}, time.Time{}, err
	}
	return beneficiaryDestinationReceipt{
		ActorID:         cmd.ActorID,
		BeneficiaryRole: cmd.BeneficiaryRole,
		DestinationID:   cmd.OperationID,
		OperationID:     cmd.OperationID,
		Status:          cmd.Status,
		State:           state,
	}, expires, nil
}

func mountBeneficiarySettlementRoutes(mux *walletRoutes, identity identityReader, reader beneficiaryDestinationReader, recorder beneficiaryDestinationRecorder) {
	mux.mountBrowser("GET /v1/captains/me/settlement-destination", browserCaptain, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "captain", "getCurrentCaptainSettlementDestination")
		}, func(ctx context.Context, actorID string) (any, error) {
			if reader == nil {
				return nil, errors.New("destination reader unavailable")
			}
			res, err := reader(ctx, actorID, "captain")
			if err != nil || !res.validFor(actorID, "captain") {
				return nil, errors.New("invalid captain destination readback")
			}
			return res, nil
		})
	})
	mux.mountBrowser("GET /v1/operators/beneficiaries/{beneficiaryRole}/{actorId}/destination", browserOperator, walletTargetBeneficiary, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		role := r.PathValue("beneficiaryRole")
		targetActor := r.PathValue("actorId")
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return verifyFinanceDestinationOperator(ctx, identity, auth, "getOperatorBeneficiaryDestination")
		}, func(ctx context.Context, _ string) (any, error) {
			if reader == nil {
				return nil, errors.New("destination reader unavailable")
			}
			res, err := reader(ctx, targetActor, role)
			if err != nil || !res.validFor(targetActor, role) {
				return nil, errors.New("invalid beneficiary destination readback")
			}
			return res, nil
		})
	})
	mux.mountBrowser("POST /v1/operators/beneficiaries/{beneficiaryRole}/{actorId}/destination", browserOperator, walletTargetBeneficiary, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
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
			OperationID         string `json:"operationId"`
			ProviderID          string `json:"providerId"`
			IdentifierType      string `json:"identifierType"`
			ReceivingIdentifier string `json:"receivingIdentifier"`
			OfficialName        string `json:"officialName"`
			Status              string `json:"status"`
			Reason              string `json:"reason"`
		}
		if !decodeWalletJSONCommand(ctx, w, r, beneficiaryDestinationMaxBody, &wire) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		cmd := beneficiaryDestinationCommand{
			ActorID:             r.PathValue("actorId"),
			BeneficiaryRole:     r.PathValue("beneficiaryRole"),
			OperationID:         wire.OperationID,
			ProviderID:          wire.ProviderID,
			IdentifierType:      wire.IdentifierType,
			ReceivingIdentifier: wire.ReceivingIdentifier,
			OfficialName:        wire.OfficialName,
			Status:              wire.Status,
			Reason:              wire.Reason,
		}
		if !cmd.valid() {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if recorder == nil {
			failure(w, http.StatusServiceUnavailable, "DESTINATION_UNCONFIRMED")
			return
		}
		receipt, expires, err := recorder(ctx, auth, cmd)
		switch {
		case err == nil:
			reply(w, http.StatusOK, receipt, "DESTINATION_UNCONFIRMED", ctx, expires)
		case errors.Is(err, errDestinationInvalid):
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
		case errors.Is(err, errDestinationUnauthorized):
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		case errors.Is(err, errDestinationForbidden):
			failure(w, http.StatusForbidden, "FORBIDDEN")
		case errors.Is(err, errDestinationConflict):
			reply(w, http.StatusConflict, map[string]string{"error": "DESTINATION_CONFLICT"}, "DESTINATION_UNCONFIRMED", ctx, expires)
		default:
			failure(w, http.StatusServiceUnavailable, "DESTINATION_UNCONFIRMED")
		}
	})
}
