package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"time"
)

// VerifySandboxProviderFunding admits only a synthetic provider record through
// the same isolated posting and current-authority boundary as direct funding.
func VerifySandboxProviderFunding(ctx context.Context, db *sql.DB, identityOrigin, providerOrigin, token, reference string, amount int64) (string, error) {
	return executeSandboxFunding(ctx, db, identityOrigin, token, sandboxFundingCommand{kind: sandboxProviderPost, role: "customer", reference: reference, amount: amount, providerOrigin: providerOrigin})
}

type sandboxProviderEvidence struct {
	Reference string `json:"reference"`
	ActorID   string `json:"actorId"`
	AmountYer string `json:"amountYer"`
	FeeYer    string `json:"feeYer"`
	Currency  string `json:"currency"`
	Status    string `json:"status"`
}

var sandboxProviderClient = ownerHTTPClient(500*time.Millisecond, 1500*time.Millisecond, false)

// The fixture explicitly supplies the actual fee, not a rate or a default.
// Negative net settlement is outside this admitted synthetic funding model.
func verifySandboxProviderEvidence(ctx context.Context, origin, reference, actor string, amount int64) (int64, error) {
	if !validLoopbackOwnerOrigin(origin) || !sandboxReference.MatchString(reference) || !validActorID(actor) || amount < 1 {
		return 0, errors.New("sandbox provider requires explicit isolated loopback configuration")
	}
	var evidence sandboxProviderEvidence
	status, err := requestOwnerDocument(ctx, sandboxProviderClient, origin+"/sandbox/v1/funding/"+reference, "", &evidence, 1024, sandboxProviderDocument)
	if err != nil || status != http.StatusOK {
		return 0, errors.New("sandbox provider response unconfirmed; reconcile same reference")
	}
	fee, feeOK := parseInt64YER(evidence.FeeYer)
	if evidence.Reference != reference || evidence.ActorID != actor ||
		evidence.AmountYer != strconv.FormatInt(amount, 10) || evidence.Currency != "YER" ||
		!feeOK || fee > amount {
		return 0, errors.New("sandbox provider evidence does not match the authorized funding")
	}
	switch evidence.Status {
	case "SUCCEEDED":
		return fee, nil
	case "FAILED", "PENDING":
		return 0, errors.New("sandbox provider funding not confirmed; no credit posted")
	default:
		return 0, errors.New("sandbox provider status unrecognized; no credit posted")
	}
}
