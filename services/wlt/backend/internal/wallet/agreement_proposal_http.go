package wallet

import (
	"context"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"net/http"
	"time"
)

type agreementProposalWire struct {
	ExpectedVersion        *int64   `json:"expectedVersion"`
	OperationID            string   `json:"operationId"`
	FeeModel               string   `json:"feeModel"`
	Collector              string   `json:"collector"`
	CommissionBasisPoints  *int32   `json:"commissionBasisPoints"`
	SubscriptionAmountYER  *string  `json:"subscriptionAmountYer"`
	SubscriptionPeriodDays *int32   `json:"subscriptionPeriodDays"`
	FulfillmentModes       []string `json:"fulfillmentModes"`
	ProposedEffectiveAt    string   `json:"proposedEffectiveAt"`
	Reason                 string   `json:"reason"`
}

type agreementProposalHTTPReceipt struct {
	StoreID     string `json:"storeId"`
	Version     int64  `json:"version"`
	OperationID string `json:"operationId"`
	State       string `json:"state"`
}

type agreementProposalExecutor func(context.Context, string, AgreementProposal) (AgreementProposalReceipt, time.Time, error)

func decodeAgreementProposal(ctx context.Context, w http.ResponseWriter, r *http.Request) (AgreementProposal, bool) {
	var wire agreementProposalWire
	if !decodeWalletJSONCommand(ctx, w, r, agreementCommandMaxBody, &wire) || wire.ExpectedVersion == nil {
		return AgreementProposal{}, false
	}
	proposedAt, valid := financialdomain.ParseAgreementInstant(wire.ProposedEffectiveAt)
	if !valid {
		return AgreementProposal{}, false
	}
	var amount *int64
	if wire.SubscriptionAmountYER != nil {
		parsed, valid := financialdomain.ParseInt64YER(*wire.SubscriptionAmountYER)
		if !valid || parsed < 1 {
			return AgreementProposal{}, false
		}
		amount = &parsed
	}
	return freezeAgreementProposal(AgreementProposal{
		StoreID: r.PathValue("storeID"), ExpectedVersion: *wire.ExpectedVersion, OperationID: wire.OperationID,
		FeeModel: wire.FeeModel, Collector: wire.Collector, CommissionBasisPoints: wire.CommissionBasisPoints,
		SubscriptionAmountYER: amount, SubscriptionPeriodDays: wire.SubscriptionPeriodDays, FulfillmentModes: wire.FulfillmentModes,
		ProposedEffectiveAt: proposedAt, Reason: wire.Reason,
	})
}

func agreementProposalHandler(execute agreementProposalExecutor) walletOperationHandler {
	return agreementCommandHandler("PROPOSAL_CONFLICT", "PROPOSAL_UNCONFIRMED", decodeAgreementProposal,
		func(ctx context.Context, token string, input AgreementProposal) (agreementProposalHTTPReceipt, time.Time, error) {
			if execute == nil {
				return agreementProposalHTTPReceipt{}, time.Time{}, ErrAgreementUnconfirmed
			}
			receipt, expires, err := execute(ctx, token, input)
			if err != nil {
				return agreementProposalHTTPReceipt{}, expires, err
			}
			if receipt.Version != input.ExpectedVersion+1 {
				return agreementProposalHTTPReceipt{}, time.Time{}, ErrAgreementUnconfirmed
			}
			state := "RECORDED"
			if receipt.Replay {
				state = "REPLAYED"
			}
			return agreementProposalHTTPReceipt{StoreID: input.StoreID, Version: receipt.Version,
				OperationID: input.OperationID, State: state}, expires, nil
		})
}
