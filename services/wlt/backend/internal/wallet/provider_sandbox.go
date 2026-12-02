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
	return executeSandboxFunding(ctx, db, identityOrigin, token, sandboxFundingCommand{kind: sandboxProviderPost, reference: reference, amount: amount, providerOrigin: providerOrigin})
}

type sandboxProviderEvidence struct {
	Reference string `json:"reference"`
	ActorID   string `json:"actorId"`
	AmountYer string `json:"amountYer"`
	Currency  string `json:"currency"`
	Status    string `json:"status"`
}

var sandboxProviderClient = ownerHTTPClient(500*time.Millisecond, 1500*time.Millisecond, false)

func verifySandboxProviderEvidence(ctx context.Context, origin, reference, actor string, amount int64) error {
	if !validLoopbackOwnerOrigin(origin) || !sandboxReference.MatchString(reference) || !validActorID(actor) || amount < 1 {
		return errors.New("sandbox provider requires explicit isolated loopback configuration")
	}
	var evidence sandboxProviderEvidence
	status, err := requestOwnerDocument(ctx, sandboxProviderClient, origin+"/sandbox/v1/funding/"+reference, "", &evidence, 1024, sandboxProviderDocument)
	if err != nil || status != http.StatusOK {
		return errors.New("sandbox provider response unconfirmed; reconcile same reference")
	}
	if evidence.Reference != reference || evidence.ActorID != actor ||
		evidence.AmountYer != strconv.FormatInt(amount, 10) || evidence.Currency != "YER" {
		return errors.New("sandbox provider evidence does not match the authorized funding")
	}
	switch evidence.Status {
	case "SUCCEEDED":
		return nil
	case "FAILED", "PENDING":
		return errors.New("sandbox provider funding not confirmed; no credit posted")
	default:
		return errors.New("sandbox provider status unrecognized; no credit posted")
	}
}
