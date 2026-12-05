package wallet

import (
	"context"
	"database/sql"
	"slices"
	"time"

	"github.com/lib/pq"
)

// AgreementProposal is an immutable retry payload for proposed terms.
// WLT obtains the actor and Store relation at the owner boundary.
type AgreementProposal struct {
	StoreID                string
	ExpectedVersion        int64
	OperationID            string
	FeeModel               string
	Collector              string
	CommissionBasisPoints  *int32
	SubscriptionAmountYER  *int64
	SubscriptionPeriodDays *int32
	FulfillmentModes       []string
	ProposedEffectiveAt    time.Time
	Reason                 string
}

type AgreementProposalReceipt struct {
	Version int64
	Replay  bool
}

func freezeAgreementProposal(input AgreementProposal) (AgreementProposal, bool) {
	if !storeIDRule.MatchString(input.StoreID) || !agreementOperationID.MatchString(input.OperationID) ||
		input.ExpectedVersion < 0 || input.ExpectedVersion >= 9007199254740991 ||
		!validAgreementReason(input.Reason) || len(input.FulfillmentModes) < 1 || len(input.FulfillmentModes) > 3 {
		return AgreementProposal{}, false
	}
	input.ProposedEffectiveAt = input.ProposedEffectiveAt.UTC()
	input.FulfillmentModes = slices.Clone(input.FulfillmentModes)
	if input.CommissionBasisPoints != nil {
		points := *input.CommissionBasisPoints
		input.CommissionBasisPoints = &points
	}
	if input.SubscriptionAmountYER != nil {
		amount := *input.SubscriptionAmountYER
		input.SubscriptionAmountYER = &amount
	}
	if input.SubscriptionPeriodDays != nil {
		days := *input.SubscriptionPeriodDays
		input.SubscriptionPeriodDays = &days
	}
	if !validAgreementTerms(input.FeeModel, input.Collector, input.CommissionBasisPoints,
		input.SubscriptionAmountYER, input.SubscriptionPeriodDays, input.FulfillmentModes, input.ProposedEffectiveAt) {
		return AgreementProposal{}, false
	}
	return input, true
}

// RecordFinanceAgreementProposal appends proposed terms for a current
// Finance Operator and an existing Store. Consent, review and activation
// follow separate WLT transitions.
func RecordFinanceAgreementProposal(ctx context.Context, db *sql.DB, identityOrigin, dshOrigin, token string, input AgreementProposal, containerMode bool) (AgreementProposalReceipt, error) {
	peers, err := newAgreementPeers(identityOrigin, dshOrigin, containerMode)
	if err != nil {
		return AgreementProposalReceipt{}, err
	}
	return recordAgreementProposal(ctx, db, peers, token, input)
}

func recordAgreementProposal(ctx context.Context, db *sql.DB, peers agreementPeers, token string, input AgreementProposal) (AgreementProposalReceipt, error) {
	proposal, valid := freezeAgreementProposal(input)
	if db == nil || !valid {
		return AgreementProposalReceipt{}, ErrAgreementInvalid
	}
	authority, err := agreementCommandAuthority(peers, token, proposal.StoreID, financeProposal)
	if err != nil {
		return AgreementProposalReceipt{}, err
	}
	return executeAgreementCommand(ctx, db, authority, func(ctx context.Context, tx *sql.Tx, actor principal, standing financialStanding) (AgreementProposalReceipt, error) {
		var receipt AgreementProposalReceipt
		err := scanUniqueOwnerRow(ctx, tx, `SELECT version,replay FROM
			wlt.append_commercial_agreement_proposal($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) LIMIT 2`,
			[]any{proposal.StoreID, proposal.ExpectedVersion, proposal.OperationID, standing.Relation,
				proposal.FeeModel, proposal.Collector, proposal.CommissionBasisPoints, proposal.SubscriptionAmountYER,
				proposal.SubscriptionPeriodDays, pq.Array(proposal.FulfillmentModes), proposal.ProposedEffectiveAt,
				actor.ActorID, proposal.Reason}, &receipt.Version, &receipt.Replay)
		if err != nil {
			return AgreementProposalReceipt{}, agreementWriteError(err)
		}
		if receipt.Version != proposal.ExpectedVersion+1 {
			return AgreementProposalReceipt{}, ErrAgreementUnconfirmed
		}
		return receipt, nil
	})
}
