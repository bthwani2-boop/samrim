package wallet

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"
)

const balanceSQL = `SELECT COALESCE(b.balance_yer,0)::text,COALESCE(b.available_yer,0)::text
	FROM (SELECT $1::text AS actor_id) a
	LEFT JOIN wlt.customer_wallet_availability b ON b.actor_id=a.actor_id`

// Financial instants must be exact PostgreSQL microseconds and nonzero
// UTC RFC 3339 dates. Rounding changes replay and keyset identity.
func validFinancialInstant(at time.Time) bool {
	at = at.UTC()
	return !at.IsZero() && at.Year() >= 1 && at.Year() <= 9999 && at.Nanosecond()%1000 == 0
}

// NewHandler mounts one canonical read/write serving mux in either isolated mode.
// The entrypoint supplies the existing readiness callback; its database
// admission remains independent of financial authorization.
func NewHandler(db *sql.DB, identityOrigin, dshOrigin string, containerMode bool, health http.HandlerFunc) (http.Handler, error) {
	peers, err := newAgreementPeers(identityOrigin, dshOrigin, containerMode)
	if err != nil {
		return nil, err
	}
	mux, err := newWalletHandler(db, identityOrigin, containerMode, dshOrigin)
	if err != nil {
		return nil, err
	}
	mountAgreementCommandRoutes(mux,
		func(ctx context.Context, token string, d AgreementDecision) (string, error) {
			return recordAgreementDecision(ctx, db, peers, token, d, merchantStage)
		},
		func(ctx context.Context, token string, d AgreementDecision) (string, error) {
			return recordAgreementDecision(ctx, db, peers, token, d, financeStage)
		},
		func(ctx context.Context, token string, p AgreementProposal) (AgreementProposalReceipt, error) {
			return recordAgreementProposal(ctx, db, peers, token, p)
		},
	)
	if health != nil {
		mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet {
				w.Header().Set("Allow", "GET")
				failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
				return
			}
			if !admitWalletRead(r, false) {
				failure(w, http.StatusBadRequest, "INVALID_REQUEST")
				return
			}
			health(w, r)
		})
	}
	return canonicalWalletPaths(mux), nil
}

func newWalletHandler(db *sql.DB, identityOrigin string, containerMode bool, dshOrigin ...string) (*http.ServeMux, error) {
	if db == nil {
		return nil, errors.New("WLT balance reader unavailable")
	}
	return newHandlerWithHistoryMode(identityOrigin, func(ctx context.Context, actorID string) (walletAmounts, error) {
		var balance walletAmounts
		err := db.QueryRowContext(ctx, balanceSQL, actorID).Scan(&balance.Posted, &balance.Available)
		return balance, err
	}, func(ctx context.Context, actorID string, cursor *historyCursor) (fundingHistory, error) {
		return readFundingHistory(ctx, db, actorID, cursor)
	}, func(ctx context.Context, storeID string) (agreementResult, error) {
		return readAgreement(ctx, db, storeID)
	}, func(ctx context.Context, actor, checkout string) (allocationReadback, error) {
		return readOrderPaymentAllocation(ctx, db, actor, checkout)
	}, containerMode, dshOrigin...)
}
