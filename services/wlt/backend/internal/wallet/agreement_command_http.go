package wallet

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
)

const agreementCommandMaxBody = 4096

type agreementDecisionWire struct {
	Version             int64  `json:"version"`
	ProposalOperationID string `json:"proposalOperationId"`
	OperationID         string `json:"operationId"`
	Decision            string `json:"decision"`
	Reason              string `json:"reason"`
}

type agreementDecisionReceipt struct {
	StoreID             string `json:"storeId"`
	Version             int64  `json:"version"`
	ProposalOperationID string `json:"proposalOperationId"`
	OperationID         string `json:"operationId"`
	State               string `json:"state"`
}

type agreementDecisionExecutor func(context.Context, string, AgreementDecision) (string, time.Time, error)

func mountAgreementCommandRoutes(mux *walletRoutes, merchant, finance agreementDecisionExecutor, propose agreementProposalExecutor) {
	mux.mountBrowser("POST /v1/merchants/stores/{storeID}/commercial-agreement/decisions", browserMerchant, walletTargetStore, agreementDecisionHandler(merchantStage, merchant))
	mux.mountBrowser("POST /v1/operators/stores/{storeID}/commercial-agreement/decisions", browserOperator, walletTargetStore, agreementDecisionHandler(financeStage, finance))
	mux.mountBrowser("POST /v1/operators/stores/{storeID}/commercial-agreement/proposals", browserOperator, walletTargetStore, agreementProposalHandler(propose))
}

func decodeAgreementDecision(ctx context.Context, w http.ResponseWriter, r *http.Request, stage decisionStage) (AgreementDecision, bool) {
	var wire agreementDecisionWire
	if !decodeWalletJSONCommand(ctx, w, r, agreementCommandMaxBody, &wire) {
		return AgreementDecision{}, false
	}
	d := AgreementDecision{StoreID: r.PathValue("storeID"), Version: wire.Version,
		ProposalOperationID: wire.ProposalOperationID, OperationID: wire.OperationID,
		Decision: wire.Decision, Reason: wire.Reason}
	return d, validAgreementDecision(d, stage)
}

func agreementDecisionHandler(stage decisionStage, execute agreementDecisionExecutor) walletOperationHandler {
	return agreementCommandHandler("DECISION_CONFLICT", "DECISION_UNCONFIRMED",
		func(ctx context.Context, w http.ResponseWriter, r *http.Request) (AgreementDecision, bool) {
			return decodeAgreementDecision(ctx, w, r, stage)
		},
		func(ctx context.Context, token string, d AgreementDecision) (agreementDecisionReceipt, time.Time, error) {
			if execute == nil {
				return agreementDecisionReceipt{}, time.Time{}, ErrAgreementUnconfirmed
			}
			state, expires, err := execute(ctx, token, d)
			if err != nil {
				return agreementDecisionReceipt{}, expires, err
			}
			if state != "RECORDED" && state != "REPLAYED" {
				return agreementDecisionReceipt{}, time.Time{}, ErrAgreementUnconfirmed
			}
			return agreementDecisionReceipt{StoreID: d.StoreID, Version: d.Version,
				ProposalOperationID: d.ProposalOperationID, OperationID: d.OperationID, State: state}, expires, nil
		})
}

func agreementCommandHandler[I, R any](conflict, unconfirmed string,
	decode func(context.Context, http.ResponseWriter, *http.Request) (I, bool),
	execute func(context.Context, string, I) (R, time.Time, error)) walletOperationHandler {
	return func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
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
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		if ctx.Err() != nil {
			failure(w, http.StatusServiceUnavailable, unconfirmed)
			return
		}
		input, valid := decode(ctx, w, r)
		if ctx.Err() != nil {
			failure(w, http.StatusServiceUnavailable, unconfirmed)
			return
		}
		if !valid {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		result, expires, err := execute(ctx, strings.TrimPrefix(auth, "Bearer "), input)
		switch {
		case ctx.Err() != nil:
			failure(w, http.StatusServiceUnavailable, unconfirmed)
		case errors.Is(err, ErrAgreementInvalid):
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
		case errors.Is(err, ErrAgreementUnauthorized):
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		case errors.Is(err, ErrAgreementForbidden):
			failure(w, http.StatusForbidden, "FORBIDDEN")
		case errors.Is(err, ErrAgreementConflict):
			reply(w, http.StatusConflict, map[string]string{"error": conflict}, unconfirmed, ctx, expires)
		case err != nil:
			// The owner may have committed before transport confirmation was lost.
			// Never claim rejection, activate terms or retry with a new operation ID.
			failure(w, http.StatusServiceUnavailable, unconfirmed)
		default:
			reply(w, http.StatusOK, result, unconfirmed, ctx, expires)
		}
	}
}
