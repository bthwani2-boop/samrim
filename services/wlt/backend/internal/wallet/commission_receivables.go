package wallet

import (
	"context"
	"database/sql"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"math/big"
	"net/http"
)

type commissionReceivablesReader func(context.Context, string) (commissionReceivablesSummary, error)

type commissionReceivablesSummary struct {
	StoreID         string `json:"storeId"`
	Currency        string `json:"currency"`
	TotalAccruedYER string `json:"totalAccruedYer"`
	TotalClearedYER string `json:"totalClearedYer"`
	OutstandingYER  string `json:"outstandingYer"`
	ReceivableCount int64  `json:"receivableCount"`
	RemittanceCount int64  `json:"remittanceCount"`
}

const storeCommissionReceivablesSQL = `SELECT
	COALESCE(b.total_accrued_yer,0)::text,
	COALESCE(b.total_cleared_yer,0)::text,
	COALESCE(b.outstanding_yer,0)::text,
	COALESCE(b.receivable_count,0),
	COALESCE(b.remittance_count,0)
	FROM (SELECT $1::text AS store_id) s
	LEFT JOIN wlt.store_commission_receivable_balances b ON b.store_id=s.store_id
	LIMIT 2`

// Verify exact whole-YER conservation using arbitrary-precision integers so
// large Store totals never overflow int64.
func (s commissionReceivablesSummary) validFor(store string) bool {
	if !financialdomain.ValidStoreID(store) || s.StoreID != store || s.Currency != "YER" ||
		!financialdomain.ValidDecimalYER(s.TotalAccruedYER) ||
		!financialdomain.ValidDecimalYER(s.TotalClearedYER) ||
		!financialdomain.ValidDecimalYER(s.OutstandingYER) ||
		s.ReceivableCount < 0 || s.ReceivableCount > financialdomain.MaxVersion ||
		s.RemittanceCount < 0 || s.RemittanceCount > financialdomain.MaxVersion {
		return false
	}
	accrued, ok1 := new(big.Int).SetString(s.TotalAccruedYER, 10)
	cleared, ok2 := new(big.Int).SetString(s.TotalClearedYER, 10)
	outstanding, ok3 := new(big.Int).SetString(s.OutstandingYER, 10)
	if !ok1 || !ok2 || !ok3 {
		return false
	}
	sum := new(big.Int).Add(cleared, outstanding)
	return accrued.Cmp(sum) == 0
}

func readStoreCommissionReceivables(ctx context.Context, tx *sql.Tx, store string) (commissionReceivablesSummary, error) {
	result := commissionReceivablesSummary{StoreID: store, Currency: "YER"}
	err := scanUniqueOwnerRow(ctx, tx, storeCommissionReceivablesSQL, []any{store},
		&result.TotalAccruedYER, &result.TotalClearedYER, &result.OutstandingYER,
		&result.ReceivableCount, &result.RemittanceCount)
	return result, err
}

func commissionReceivablesReadHandler(peers ownerPeers, operation agreementOperation, reader commissionReceivablesReader) walletOperationHandler {
	return func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		store := r.PathValue("storeID")
		authority := agreementReadAuthority{scope: agreementAuthority{ownerPeers: peers, store: store, operation: operation}}
		serveAuthorizedRead(w, r, authority.verify, func(ctx context.Context, _ string) (any, error) {
			if authority.standing == nil || reader == nil {
				return nil, errors.New("commission receivables read unavailable")
			}
			summary, err := reader(ctx, store)
			if err != nil {
				return nil, err
			}
			if !summary.validFor(store) {
				return nil, errors.New("invalid commission receivables summary")
			}
			return summary, nil
		})
	}
}

func mountCommissionReceivablesReadRoutes(mux *walletRoutes, peers ownerPeers, reader commissionReceivablesReader) {
	mux.mountBrowser("GET /v1/operators/stores/{storeID}/commission-receivables", browserOperator, walletTargetStore, commissionReceivablesReadHandler(peers, financeReceivables, reader))
	mux.mountBrowser("GET /v1/merchants/stores/{storeID}/commission-receivables", browserMerchant, walletTargetStore, commissionReceivablesReadHandler(peers, merchantReceivables, reader))
}
