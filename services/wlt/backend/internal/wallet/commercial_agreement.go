package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/lib/pq"
)

var storeIDRule = regexp.MustCompile("^[a-z0-9-]{1,64}$")

type agreementReader func(context.Context, string) (agreementResult, error)

type agreementResult struct {
	StoreID  string             `json:"storeId"`
	Proposal *agreementProposal `json:"proposal"`
}
type agreementProposal struct {
	Version                int64     `json:"version"`
	OperationID            string    `json:"operationId"`
	Relation               string    `json:"storeRelation"`
	FeeModel               string    `json:"feeModel"`
	Collector              string    `json:"collector"`
	Currency               string    `json:"currency"`
	CommissionBasisPoints  *int32    `json:"commissionBasisPoints"`
	SubscriptionAmountYER  *string   `json:"subscriptionAmountYer"`
	SubscriptionPeriodDays *int32    `json:"subscriptionPeriodDays"`
	FulfillmentModes       []string  `json:"fulfillmentModes"`
	ProposedEffectiveAt    time.Time `json:"proposedEffectiveAt"`
	ReviewState            string    `json:"reviewState"`
}

// Both proposal commands and review projections use the same terms domain.
func validAgreementTerms(feeModel, collector string, points *int32, amount *int64, days *int32, modes []string, effective time.Time) bool {
	if (collector != "PLATFORM_MANAGED" && collector != "STORE_MANAGED") ||
		len(modes) < 1 || len(modes) > 3 || !validFinancialInstant(effective) {
		return false
	}
	seen := make(map[string]bool, len(modes))
	for _, mode := range modes {
		if seen[mode] || (mode != "BTHWANI_CAPTAIN" && mode != "PARTNER_CAPTAIN" && mode != "CUSTOMER_PICKUP") {
			return false
		}
		seen[mode] = true
	}
	switch feeModel {
	case "COMMISSION":
		return points != nil && *points >= 0 && *points <= 10000 && amount == nil && days == nil
	case "SUBSCRIPTION":
		return points == nil && amount != nil && *amount > 0 && days != nil && *days > 0
	default:
		return false
	}
}

func (r agreementResult) validFor(store string) bool {
	if !storeIDRule.MatchString(store) || r.StoreID != store {
		return false
	}
	p := r.Proposal
	if p == nil {
		return true
	}
	if p.Version < 1 || p.Version > 9007199254740991 || !agreementOperationID.MatchString(p.OperationID) ||
		(p.Relation != "DIRECT" && p.Relation != "MARKETPLACE") || p.Currency != "YER" ||
		p.ProposedEffectiveAt.Location() != time.UTC {
		return false
	}
	switch p.ReviewState {
	case "AWAITING_MERCHANT_CONSENT", "AWAITING_FINANCE_REVIEW", "DECLINED", "FINANCE_REJECTED", "REVIEW_APPROVED_PENDING_ACTIVATION":
	default:
		return false
	}
	var amount *int64
	if p.SubscriptionAmountYER != nil {
		n, ok := parseInt64YER(*p.SubscriptionAmountYER)
		if !ok {
			return false
		}
		amount = &n
	}
	return validAgreementTerms(p.FeeModel, p.Collector, p.CommissionBasisPoints, amount,
		p.SubscriptionPeriodDays, p.FulfillmentModes, p.ProposedEffectiveAt)
}

func readAdmittedAgreement(ctx context.Context, reader agreementReader, store string) (agreementResult, error) {
	if reader == nil {
		return agreementResult{}, errors.New("agreement read unavailable")
	}
	result, err := reader(ctx, store)
	if err != nil {
		return agreementResult{}, err
	}
	if !result.validFor(store) {
		return agreementResult{}, errors.New("invalid agreement readback")
	}
	return result, nil
}

func readAgreement(ctx context.Context, db *sql.Tx, store string) (agreementResult, error) {
	result := agreementResult{StoreID: store}
	var p agreementProposal
	err := scanUniqueOwnerRow(ctx, db, `SELECT version,operation_id,store_relation,fee_model,collector,currency,
		commission_basis_points,subscription_amount_yer::text,subscription_period_days,
		fulfillment_modes,proposed_effective_at,review_state
		FROM wlt.latest_commercial_agreement_reviews WHERE store_id=$1 LIMIT 2`,
		[]any{store}, &p.Version, &p.OperationID, &p.Relation, &p.FeeModel, &p.Collector, &p.Currency,
		&p.CommissionBasisPoints, &p.SubscriptionAmountYER, &p.SubscriptionPeriodDays,
		pq.Array(&p.FulfillmentModes), &p.ProposedEffectiveAt, &p.ReviewState)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	p.ProposedEffectiveAt = p.ProposedEffectiveAt.UTC()
	result.Proposal = &p
	return result, nil
}

// Review reads and commands share the same authoritative observation. Each
// read retains its exact admitted DSH Store fact until disclosure; neither
// an absent WLT proposal nor Finance permission alone identifies a Store.
type agreementReadAuthority struct {
	scope    agreementAuthority
	standing *financialStanding
}

func (a *agreementReadAuthority) verify(ctx context.Context, auth string) (principal, int) {
	a.scope.auth = auth
	actor, standing, err := a.scope.current(ctx)
	switch {
	case errors.Is(err, ErrAgreementUnauthorized):
		return principal{}, http.StatusUnauthorized
	case errors.Is(err, ErrAgreementForbidden):
		return principal{}, http.StatusForbidden
	case err != nil:
		return principal{}, http.StatusServiceUnavailable
	}
	if a.standing != nil && *a.standing != standing {
		return principal{}, http.StatusForbidden
	}
	a.standing = &standing
	return actor, http.StatusOK
}

func (a *agreementReadAuthority) read(ctx context.Context, reader agreementReader) (any, error) {
	if a.standing == nil {
		return nil, errors.New("agreement scope unavailable")
	}
	result, err := readAdmittedAgreement(ctx, reader, a.scope.store)
	if err != nil {
		return nil, err
	}
	if result.Proposal != nil && result.Proposal.Relation != a.standing.Relation {
		return nil, errors.New("agreement owner relation mismatch")
	}
	return result, nil
}

func agreementReadHandler(peers agreementPeers, stage decisionStage, reader agreementReader) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		store := r.PathValue("storeID")
		if !storeIDRule.MatchString(store) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		authority := agreementReadAuthority{scope: agreementAuthority{agreementPeers: peers, stage: stage, store: store, operation: "getOwnedMerchantCommercialAgreementReview"}}
		serveAuthorizedRead(w, r, authority.verify, func(ctx context.Context, _ string) (any, error) {
			return authority.read(ctx, reader)
		}, false, stage == merchantStage)
	}
}
