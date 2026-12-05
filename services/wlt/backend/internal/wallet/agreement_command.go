package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lib/pq"
)

// AgreementDecision binds one immutable proposal and one retry identity.
// The actor is obtained from Identity; clients cannot supply it.
type AgreementDecision struct {
	StoreID             string
	Version             int64
	ProposalOperationID string
	OperationID         string
	Decision            string
	Reason              string
}

var (
	ErrAgreementInvalid      = errors.New("invalid agreement decision")
	ErrAgreementUnauthorized = errors.New("current authenticated session required")
	ErrAgreementForbidden    = errors.New("current agreement authority required")
	ErrAgreementConflict     = errors.New("agreement decision conflicts with recorded terms")
	ErrAgreementUnconfirmed  = errors.New("agreement decision unconfirmed; retry the same operation and payload")
	agreementOperationID     = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)
)

type decisionStage uint8

const (
	merchantStage decisionStage = iota
	financeStage
)

func validAgreementDecision(d AgreementDecision, stage decisionStage) bool {
	validMode := (stage == merchantStage && (d.Decision == "ACCEPTED" || d.Decision == "DECLINED")) ||
		(stage == financeStage && (d.Decision == "FINANCE_APPROVED" || d.Decision == "FINANCE_REJECTED"))
	return validMode && storeIDRule.MatchString(d.StoreID) && d.Version >= 1 && d.Version <= 9007199254740991 &&
		agreementOperationID.MatchString(d.ProposalOperationID) && agreementOperationID.MatchString(d.OperationID) &&
		validAgreementReason(d.Reason)
}

func validAgreementReason(reason string) bool {
	return utf8.ValidString(reason) && reason != "" && utf8.RuneCountInString(reason) <= 300 &&
		strings.TrimSpace(reason) == reason && !strings.ContainsFunc(reason, unicode.IsControl)
}

func agreementAuthorityError(status int) error {
	switch status {
	case http.StatusUnauthorized:
		return ErrAgreementUnauthorized
	case http.StatusForbidden:
		return ErrAgreementForbidden
	default:
		return ErrAgreementUnconfirmed
	}
}

type financialStanding struct {
	ActorID      string `json:"actorId"`
	StoreID      string `json:"storeId"`
	Relation     string `json:"relation"`
	OwnerActorID string `json:"ownerActorId"`
}

// Shared DSH authority read for isolated proposal and decision commands.
// An unpublished Store is eligible for review but conveys no checkout rights.
func financeStoreStanding(ctx context.Context, identity identityReader, origin, auth, actorID, storeID string, containerMode bool) (financialStanding, int) {
	var standing financialStanding
	if admitted, err := admitDSHOrigin(containerMode, []string{origin}); err != nil || admitted == "" || !storeIDRule.MatchString(storeID) {
		return standing, http.StatusServiceUnavailable
	}
	endpoint := origin + "/v1/operators/stores/" + storeID + "/financial-standing"
	var status int
	if validOwnerGrant(auth) {
		var err error
		status, err = requestOwnerDocument(ctx, identity.client, endpoint, auth, &standing, identityReplyLimit, dshStandingDocument)
		if err != nil {
			return financialStanding{}, http.StatusServiceUnavailable
		}
	} else {
		status = identity.readBoundedOwner(ctx, auth, endpoint, &standing, identityReplyLimit, dshStandingDocument)
	}
	if status != http.StatusOK {
		return financialStanding{}, status
	}
	if standing.ActorID != actorID || standing.StoreID != storeID || !validActorID(standing.OwnerActorID) ||
		(standing.Relation != "DIRECT" && standing.Relation != "MARKETPLACE") {
		return financialStanding{}, http.StatusServiceUnavailable
	}
	return standing, http.StatusOK
}

type agreementPeers struct {
	identity         identityReader
	dshOrigin        string
	merchantEndpoint string
	containerMode    bool
}

// Admit both peers under the explicitly selected execution mode.
func newAgreementPeers(identityOrigin, dshOrigin string, containerMode bool) (agreementPeers, error) {
	identity, err := newIdentityReader(identityOrigin, containerMode)
	if err != nil {
		return agreementPeers{}, ErrAgreementUnconfirmed
	}
	origin, err := admitDSHOrigin(containerMode, []string{dshOrigin})
	if err != nil || origin == "" {
		return agreementPeers{}, ErrAgreementUnconfirmed
	}
	return agreementPeers{identity: identity, dshOrigin: origin, merchantEndpoint: origin + merchantStandingPath, containerMode: containerMode}, nil
}

type agreementOperation string

const (
	merchantReview   agreementOperation = "getOwnedMerchantCommercialAgreementReview"
	merchantDecision agreementOperation = "recordIsolatedMerchantAgreementDecision"
	financeReview    agreementOperation = "getOperatorCommercialAgreementReview"
	financeProposal  agreementOperation = "recordIsolatedFinanceAgreementProposal"
	financeDecision  agreementOperation = "recordIsolatedFinanceAgreementDecision"
)

func (o agreementOperation) stage() (decisionStage, bool) {
	switch o {
	case merchantReview, merchantDecision:
		return merchantStage, true
	case financeReview, financeProposal, financeDecision:
		return financeStage, true
	default:
		return 0, false
	}
}

type agreementAuthority struct {
	agreementPeers
	auth      string
	store     string
	operation agreementOperation
}

func (a agreementAuthority) current(ctx context.Context) (principal, financialStanding, error) {
	stage, valid := a.operation.stage()
	if !valid {
		return principal{}, financialStanding{}, ErrAgreementInvalid
	}
	var actor principal
	var standing financialStanding
	var status int
	if stage == financeStage {
		var standingAuth string
		actor, standingAuth, status = a.identity.financeAgreement(ctx, a.auth, a.operation)
		if status != http.StatusOK {
			return principal{}, financialStanding{}, agreementAuthorityError(status)
		}
		standing, status = financeStoreStanding(ctx, a.identity, a.dshOrigin, standingAuth, actor.ActorID, a.store, a.containerMode)
	} else {
		var standingAuth string
		actor, standingAuth, status = a.identity.merchantAgreement(ctx, a.auth, string(a.operation))
		if status != http.StatusOK {
			return principal{}, financialStanding{}, agreementAuthorityError(status)
		}
		var relation string
		relation, status = ownedStoreRelation(ctx, a.identity, a.merchantEndpoint, standingAuth, actor.ActorID, a.store)
		standing = financialStanding{ActorID: actor.ActorID, StoreID: a.store, Relation: relation, OwnerActorID: actor.ActorID}
	}
	if status != http.StatusOK {
		return principal{}, financialStanding{}, agreementAuthorityError(status)
	}
	// Revalidate the current Identity authority after the cross-owner read.
	var verified principal
	if stage == financeStage {
		verified, _, status = a.identity.financeAgreement(ctx, a.auth, a.operation)
	} else {
		verified, _, status = a.identity.merchantAgreement(ctx, a.auth, string(a.operation))
	}
	if status != http.StatusOK {
		return principal{}, financialStanding{}, agreementAuthorityError(status)
	}
	verified, status = reconcilePrincipal(ctx, actor, verified)
	if status != http.StatusOK {
		return principal{}, financialStanding{}, agreementAuthorityError(status)
	}
	return verified, standing, nil
}

// RecordMerchantAgreementDecision requires current Store ownership and relation.
// It cannot approve on behalf of Finance or activate terms.
func RecordMerchantAgreementDecision(ctx context.Context, db *sql.DB, identityOrigin, dshOrigin, token string, d AgreementDecision, containerMode bool) (string, error) {
	peers, err := newAgreementPeers(identityOrigin, dshOrigin, containerMode)
	if err != nil {
		return "", err
	}
	return recordAgreementDecision(ctx, db, peers, token, d, merchantStage)
}

// RecordFinanceAgreementDecision requires the current explicit Finance grant,
// actual DSH Store standing and distinct accepted consent on the exact proposal.
// Review approval is not activation, a payment authorization or a ledger write.
func RecordFinanceAgreementDecision(ctx context.Context, db *sql.DB, identityOrigin, dshOrigin, token string, d AgreementDecision, containerMode bool) (string, error) {
	peers, err := newAgreementPeers(identityOrigin, dshOrigin, containerMode)
	if err != nil {
		return "", err
	}
	return recordAgreementDecision(ctx, db, peers, token, d, financeStage)
}

// Both stages share the same isolated command principal, owner lock, durable
// operation identity and authority recheck. Unknown commit results are retried
// only using the original operation ID and identical payload.
func agreementCommandAuthority(peers agreementPeers, token, store string, operation agreementOperation) (agreementAuthority, error) {
	if operation != merchantDecision && operation != financeDecision && operation != financeProposal {
		return agreementAuthority{}, ErrAgreementInvalid
	}
	auth := "Bearer " + token
	if !validBearer(auth) && !validOwnerGrant(auth) {
		return agreementAuthority{}, ErrAgreementUnauthorized
	}
	return agreementAuthority{agreementPeers: peers, auth: auth, store: store, operation: operation}, nil
}

func confirmAgreementRuntime(ctx context.Context, tx *sql.Tx) error {
	if err := VerifyRuntimeAdmission(ctx, tx); err != nil {
		return ErrAgreementUnconfirmed
	}
	return nil
}

func executeAgreementCommand[T any](ctx context.Context, db *sql.DB, authority agreementAuthority,
	write func(context.Context, *sql.Tx, principal, financialStanding) (T, error)) (T, error) {
	var empty T
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	actor, standing, err := authority.current(ctx)
	if err != nil {
		return empty, err
	}
	ctx, cancelExpiry := context.WithDeadline(ctx, actor.Expires)
	defer cancelExpiry()
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return empty, ErrAgreementUnconfirmed
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtextextended('wlt:commercial-proposal:'||$1,0))", authority.store); err != nil {
		return empty, ErrAgreementUnconfirmed
	}
	// The Store lock can outlive the prior permission observation. Both this
	// check and the pre-commit check run in fresh READ COMMITTED snapshots.
	if err = confirmAgreementRuntime(ctx, tx); err != nil {
		return empty, err
	}
	result, outcome := write(ctx, tx, actor, standing)
	if outcome != nil && !errors.Is(outcome, ErrAgreementConflict) {
		return empty, outcome
	}
	return completeAgreementCommand(ctx, authority.current, actor, standing, result, outcome,
		func(ctx context.Context) error { return confirmAgreementRuntime(ctx, tx) }, tx.Commit)
}

// Proposal, consent and Finance review share one receipt boundary. Before
// commit, a changed authority rejects the command (or its private conflict).
// After an attempted commit, lost authority must never disclose a receipt or
// assert a definite rejection. Recovery retains the original operation ID.
func completeAgreementCommand[T any](ctx context.Context,
	observe func(context.Context) (principal, financialStanding, error),
	actor principal, standing financialStanding, result T, outcome error, verify func(context.Context) error, commit func() error) (T, error) {
	var empty T
	confirm := func() error {
		current, currentStanding, err := observe(ctx)
		if err != nil {
			return err
		}
		verified, status := reconcilePrincipal(ctx, actor, current)
		if status != http.StatusOK {
			return agreementAuthorityError(status)
		}
		if standing != currentStanding {
			return ErrAgreementForbidden
		}
		actor = verified
		return nil
	}
	if err := confirm(); err != nil {
		return empty, err
	}
	if outcome != nil {
		return empty, outcome
	}
	if commitFinancialTransaction(ctx, actor, verify, commit) != nil {
		return empty, ErrAgreementUnconfirmed
	}
	if err := confirm(); err != nil {
		return empty, ErrAgreementUnconfirmed
	}
	return result, nil
}

func agreementWriteError(err error) error {
	var pg *pq.Error
	if errors.As(err, &pg) && (pg.Code == "23514" || pg.Code == "23505" || pg.Code == "40001") {
		return ErrAgreementConflict
	}
	return ErrAgreementUnconfirmed
}

func recordAgreementDecision(ctx context.Context, db *sql.DB, peers agreementPeers, token string, d AgreementDecision, stage decisionStage) (string, error) {
	if db == nil || !validAgreementDecision(d, stage) {
		return "", ErrAgreementInvalid
	}
	operation := merchantDecision
	if stage == financeStage {
		operation = financeDecision
	}
	authority, err := agreementCommandAuthority(peers, token, d.StoreID, operation)
	if err != nil {
		return "", err
	}
	return executeAgreementCommand(ctx, db, authority, func(ctx context.Context, tx *sql.Tx, actor principal, standing financialStanding) (string, error) {
		// Under the same Store lock as the decision writer, reconcile the
		// current owner with the immutable consent on the pending proposal.
		// Completed decisions are historical; SQL alone admits exact replays.
		var version int64
		var storedRelation, reviewState string
		var consentActor sql.NullString
		err := scanUniqueOwnerRow(ctx, tx, "SELECT version,store_relation,review_state,merchant_consent_actor_id FROM wlt.latest_commercial_agreement_reviews WHERE store_id=$1 LIMIT 2", []any{d.StoreID}, &version, &storedRelation, &reviewState, &consentActor)
		if errors.Is(err, sql.ErrNoRows) {
			return "", ErrAgreementConflict
		}
		if err != nil {
			return "", ErrAgreementUnconfirmed
		}
		if storedRelation != standing.Relation {
			return "", ErrAgreementForbidden
		}
		if stage == financeStage && version == d.Version && reviewState == "AWAITING_FINANCE_REVIEW" {
			if !consentActor.Valid || consentActor.String == "" {
				return "", ErrAgreementUnconfirmed
			}
			if consentActor.String != standing.OwnerActorID {
				return "", ErrAgreementForbidden
			}
		}
		var state string
		err = tx.QueryRowContext(ctx, "SELECT wlt.record_commercial_agreement_decision($1,$2,$3,$4,$5,$6,$7)", d.StoreID, d.Version, d.ProposalOperationID, d.OperationID, d.Decision, actor.ActorID, d.Reason).Scan(&state)
		if err != nil {
			return "", agreementWriteError(err)
		}
		if state != "RECORDED" && state != "REPLAYED" {
			return "", ErrAgreementUnconfirmed
		}
		return state, nil
	})
}
