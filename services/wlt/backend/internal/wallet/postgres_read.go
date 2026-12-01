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

func NewHandler(db *sql.DB, identityOrigin string, dshOrigin ...string) (http.Handler, error) {
	mux, err := newWalletHandler(db, identityOrigin, false, dshOrigin...)
	if err != nil {
		return nil, err
	}
	return canonicalWalletPaths(mux), nil
}

// NewContainerHandler permits only the named, internal synthetic Identity service.
// It does not expand the local CLI or preview origin trust boundary.
func NewContainerHandler(db *sql.DB, identityOrigin string, dshOrigin ...string) (http.Handler, error) {
	mux, err := newWalletHandler(db, identityOrigin, true, dshOrigin...)
	if err != nil {
		return nil, err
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
