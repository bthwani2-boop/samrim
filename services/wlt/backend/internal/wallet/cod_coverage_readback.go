package wallet

import (
	"context"
	"database/sql"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"math/big"
	"net/http"
)

type captainCodCoverageReader func(context.Context, string) (captainCodCoverage, error)
type captainCodHoldReader func(context.Context, string, string) (captainCodHoldReadback, error)

type captainCodCoverage struct {
	ActorID                  string `json:"actorId"`
	Currency                 string `json:"currency"`
	PostedPersonalFundingYER string `json:"postedPersonalFundingYer"`
	ActiveCodHoldYER         string `json:"activeCodHoldYer"`
	DebitedCodYER            string `json:"debitedCodYer"`
	AvailableCodCoverYER     string `json:"availableCodCoverYer"`
}

type captainCodHoldReadback struct {
	ActorID      string          `json:"actorId"`
	AssignmentID string          `json:"assignmentId"`
	Hold         *captainCodHold `json:"hold"`
}

type captainCodHold struct {
	OrderID              string `json:"orderId"`
	StoreID              string `json:"storeId"`
	RelationshipRevision int64  `json:"relationshipRevision"`
	OrderTotalYER        string `json:"orderTotalYer"`
	CashYER              string `json:"cashYer"`
	Currency             string `json:"currency"`
	State                string `json:"state"`
}

const captainCodCoverageSQL = `SELECT
	COALESCE(c.posted_personal_funding_yer,0)::text,
	COALESCE(c.active_cod_hold_yer,0)::text,
	COALESCE(c.debited_cod_yer,0)::text,
	COALESCE(c.available_cod_cover_yer,0)::text
	FROM (SELECT $1::text AS actor_id) a
	LEFT JOIN wlt.captain_cod_coverage c ON c.actor_id=a.actor_id
	LIMIT 2`

// Verify exact whole-YER conservation using arbitrary-precision integers so
// large aggregate totals never overflow int64.
func (c captainCodCoverage) validFor(actor string) bool {
	if !validActorID(actor) || c.ActorID != actor || c.Currency != "YER" ||
		!financialdomain.ValidDecimalYER(c.PostedPersonalFundingYER) ||
		!financialdomain.ValidDecimalYER(c.ActiveCodHoldYER) ||
		!financialdomain.ValidDecimalYER(c.DebitedCodYER) ||
		!financialdomain.ValidDecimalYER(c.AvailableCodCoverYER) {
		return false
	}
	posted, ok1 := new(big.Int).SetString(c.PostedPersonalFundingYER, 10)
	held, ok2 := new(big.Int).SetString(c.ActiveCodHoldYER, 10)
	debited, ok3 := new(big.Int).SetString(c.DebitedCodYER, 10)
	avail, ok4 := new(big.Int).SetString(c.AvailableCodCoverYER, 10)
	if !ok1 || !ok2 || !ok3 || !ok4 {
		return false
	}
	sum := new(big.Int).Add(held, debited)
	sum.Add(sum, avail)
	return posted.Cmp(sum) == 0
}

// Readback is recovery evidence, never authority to hold, release, debit or
// assign a delivery. Check the complete owner projection against the verified
// request and exact bigint domain before returning it to any consumer.
func (r captainCodHoldReadback) validFor(actor, assignment string) bool {
	if !validActorID(actor) || !financialdomain.ValidID(assignment) ||
		r.ActorID != actor || r.AssignmentID != assignment {
		return false
	}
	h := r.Hold
	if h == nil {
		return true
	}
	if !financialdomain.ValidID(h.OrderID) ||
		!financialdomain.ValidStoreID(h.StoreID) ||
		h.RelationshipRevision < 1 || h.RelationshipRevision > financialdomain.MaxVersion ||
		h.Currency != "YER" ||
		(h.State != "HELD" && h.State != "RELEASED" && h.State != "DEBITED") {
		return false
	}
	total, totalOK := financialdomain.ParseInt64YER(h.OrderTotalYER)
	cash, cashOK := financialdomain.ParseInt64YER(h.CashYER)
	return totalOK && cashOK && total > 0 && cash > 0 && cash <= total
}

func readCaptainCodCoverage(ctx context.Context, tx *sql.Tx, actor string) (captainCodCoverage, error) {
	result := captainCodCoverage{ActorID: actor, Currency: "YER"}
	err := scanUniqueOwnerRow(ctx, tx, captainCodCoverageSQL, []any{actor},
		&result.PostedPersonalFundingYER, &result.ActiveCodHoldYER, &result.DebitedCodYER, &result.AvailableCodCoverYER)
	return result, err
}

// Absent and another Captain's assignment have identical owner read semantics.
// The hold, release and debit are read in one PostgreSQL statement/snapshot.
func readCaptainCodHold(ctx context.Context, tx *sql.Tx, actor, assignment string) (captainCodHoldReadback, error) {
	result := captainCodHoldReadback{ActorID: actor, AssignmentID: assignment}
	var h captainCodHold
	err := scanUniqueOwnerRow(ctx, tx, `SELECT order_id,store_id,relationship_revision,order_total_yer::text,cash_yer::text,currency,state
		FROM wlt.captain_cod_hold_readback WHERE captain_actor_id=$1 AND assignment_id=$2 LIMIT 2`,
		[]any{actor, assignment}, &h.OrderID, &h.StoreID, &h.RelationshipRevision, &h.OrderTotalYER, &h.CashYER, &h.Currency, &h.State)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	result.Hold = &h
	return result, nil
}

func mountCaptainCodReadRoutes(mux *walletRoutes, identity identityReader, coverage captainCodCoverageReader, hold captainCodHoldReader) {
	mux.mountBrowser("GET /v1/captains/me/cod-coverage", browserCaptain, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "captain", "getCurrentCaptainCodCoverage")
		}, func(ctx context.Context, actorID string) (any, error) {
			if coverage == nil {
				return nil, errors.New("Captain COD coverage unavailable")
			}
			result, err := coverage(ctx, actorID)
			if err != nil {
				return nil, err
			}
			if !result.validFor(actorID) {
				return nil, errors.New("invalid Captain COD coverage")
			}
			return result, nil
		})
	})
	mux.mountBrowser("GET /v1/captains/me/cod-holds/{assignmentID}", browserCaptain, walletTargetAssignment, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		assignment := r.PathValue("assignmentID")
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "captain", "getCurrentCaptainCodHold")
		}, func(ctx context.Context, actorID string) (any, error) {
			if hold == nil {
				return nil, errors.New("Captain COD hold readback unavailable")
			}
			result, err := hold(ctx, actorID, assignment)
			if err != nil {
				return nil, err
			}
			if !result.validFor(actorID, assignment) {
				return nil, errors.New("invalid Captain COD hold readback")
			}
			return result, nil
		})
	})
}
