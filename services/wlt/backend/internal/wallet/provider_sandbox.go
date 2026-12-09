package wallet

import (
	"context"
	"database/sql"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"net/http"
	"strconv"
	"time"
)

// The command, never the provider document, selects the wallet purpose.
const sandboxCustomerFundingPurpose = "CUSTOMER_BALANCE_FUNDING"

type sandboxProviderEvidence struct {
	Reference string `json:"reference"`
	ActorID   string `json:"actorId"`
	Purpose   string `json:"purpose"`
	AmountYer string `json:"amountYer"`
	FeeYer    string `json:"feeYer"`
	Currency  string `json:"currency"`
	Status    string `json:"status"`
}

var sandboxProviderClient = ownerHTTPClient(500*time.Millisecond, 1500*time.Millisecond, false)

// VerifySandboxProviderFunding admits synthetic inquiry evidence through the
// existing isolated FundingIntent and posting boundary, not a real transfer.
func VerifySandboxProviderFunding(ctx context.Context, db *sql.DB, identityOrigin, providerOrigin, token, reference string, amount int64) (string, error) {
	return executeSandboxFunding(ctx, db, identityOrigin, token, sandboxFundingCommand{
		kind: sandboxProviderPost, role: "customer", reference: reference, amount: amount, providerOrigin: providerOrigin,
	})
}

// VerifySandboxCaptainProviderFunding is restricted to current WLT relationship
// and DSH standing evidence in the disposable owner transaction.
func VerifySandboxCaptainProviderFunding(ctx context.Context, db *sql.DB, identityOrigin, dshOrigin, providerOrigin, token, reference string, amount int64) (string, error) {
	return executeSandboxFunding(ctx, db, identityOrigin, token, sandboxFundingCommand{
		kind: sandboxProviderPost, role: "captain", reference: reference, amount: amount, providerOrigin: providerOrigin, dshOrigin: dshOrigin,
	})
}

// Reject a missing or foreign purpose even for an actor with multiple roles.
func (e sandboxProviderEvidence) confirmedFee(reference, actor string, amount int64, role string) (int64, error) {
	purpose := sandboxCustomerFundingPurpose
	if role == "captain" {
		purpose = "CAPTAIN_BALANCE_FUNDING"
	} else if role != "customer" {
		return 0, errors.New("invalid sandbox funding role")
	}
	fee, feeOK := financialdomain.ParseInt64YER(e.FeeYer)
	if e.Reference != reference || e.ActorID != actor || e.Purpose != purpose ||
		e.AmountYer != strconv.FormatInt(amount, 10) || e.Currency != "YER" ||
		!feeOK || fee > amount {
		return 0, errors.New("sandbox provider evidence does not match the authorized funding")
	}
	switch e.Status {
	case "SUCCEEDED":
		return fee, nil
	case "FAILED", "PENDING":
		return 0, errors.New("sandbox provider funding not confirmed; no credit posted")
	default:
		return 0, errors.New("sandbox provider status unrecognized; no credit posted")
	}
}

// Unknown inquiry results retain the same reference, never another rail.
func verifySandboxProviderEvidence(ctx context.Context, origin, reference, actor string, amount int64, role string) (int64, error) {
	if !validLoopbackOwnerOrigin(origin) || !sandboxReference.MatchString(reference) || !validActorID(actor) || amount < 1 {
		return 0, errors.New("sandbox provider requires explicit isolated loopback configuration")
	}
	var evidence sandboxProviderEvidence
	status, err := requestOwnerDocument(ctx, sandboxProviderClient, origin+"/sandbox/v1/funding/"+reference, "", &evidence, 1024, sandboxProviderDocument)
	if err != nil || status != http.StatusOK {
		return 0, errors.New("sandbox provider response unconfirmed; reconcile same reference")
	}
	return evidence.confirmedFee(reference, actor, amount, role)
}
