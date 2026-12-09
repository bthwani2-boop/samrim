package wallet

import (
	"context"
	"database/sql"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"github.com/lib/pq"
	"math/big"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const commissionRemittanceMaxBody = 4096

var (
	errRemittanceInvalid      = errors.New("invalid commission remittance")
	errRemittanceUnauthorized = errors.New("unauthorized commission remittance")
	errRemittanceForbidden    = errors.New("forbidden commission remittance")
	errRemittanceConflict     = errors.New("conflicting commission remittance")
	errRemittanceUnconfirmed  = errors.New("unconfirmed commission remittance")
)

type commissionReceivablesReader func(context.Context, string) (commissionReceivablesSummary, error)
type commissionRemittanceRecorder func(context.Context, string, commissionRemittanceCommand) (commissionRemittanceReceipt, time.Time, error)

type commissionReceivablesSummary struct {
	StoreID         string `json:"storeId"`
	Currency        string `json:"currency"`
	TotalAccruedYER string `json:"totalAccruedYer"`
	TotalClearedYER string `json:"totalClearedYer"`
	OutstandingYER  string `json:"outstandingYer"`
	ReceivableCount int64  `json:"receivableCount"`
	RemittanceCount int64  `json:"remittanceCount"`
}

type commissionRemittanceCommand struct {
	StoreID           string
	OperationID       string
	ClearanceKind     string
	AmountYER         string
	EvidenceReference string
	Reason            string
}

type commissionRemittanceReceipt struct {
	StoreID           string `json:"storeId"`
	OperationID       string `json:"operationId"`
	ClearanceKind     string `json:"clearanceKind"`
	AmountYER         string `json:"amountYer"`
	Currency          string `json:"currency"`
	EvidenceReference string `json:"evidenceReference"`
	State             string `json:"state"`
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

func validBoundedText(value string, minRunes, maxRunes int) bool {
	if !utf8.ValidString(value) || strings.TrimSpace(value) != value || strings.ContainsFunc(value, unicode.IsControl) {
		return false
	}
	count := utf8.RuneCountInString(value)
	return count >= minRunes && count <= maxRunes
}

func (c commissionRemittanceCommand) parseAmount() (int64, bool) {
	if !financialdomain.ValidStoreID(c.StoreID) || !financialdomain.ValidID(c.OperationID) ||
		(c.ClearanceKind != "VERIFIED_REMITTANCE" && c.ClearanceKind != "LAWFUL_OFFSET" && c.ClearanceKind != "REVERSAL") ||
		!validBoundedText(c.EvidenceReference, 4, 128) ||
		!validBoundedText(c.Reason, 1, 300) {
		return 0, false
	}
	amount, ok := financialdomain.ParseInt64YER(c.AmountYER)
	return amount, ok && amount > 0
}

func readStoreCommissionReceivables(ctx context.Context, tx *sql.Tx, store string) (commissionReceivablesSummary, error) {
	result := commissionReceivablesSummary{StoreID: store, Currency: "YER"}
	err := scanUniqueOwnerRow(ctx, tx, storeCommissionReceivablesSQL, []any{store},
		&result.TotalAccruedYER, &result.TotalClearedYER, &result.OutstandingYER,
		&result.ReceivableCount, &result.RemittanceCount)
	return result, err
}

func recordStoreCommissionRemittance(ctx context.Context, db *sql.DB, peers ownerPeers, auth string, cmd commissionRemittanceCommand) (commissionRemittanceReceipt, time.Time, error) {
	amount, valid := cmd.parseAmount()
	if !valid {
		return commissionRemittanceReceipt{}, time.Time{}, errRemittanceInvalid
	}
	authority := agreementAuthority{ownerPeers: peers, auth: auth, store: cmd.StoreID, operation: financeRemittance}
	actor, standing, err := authority.current(ctx)
	if err != nil {
		switch {
		case errors.Is(err, ErrAgreementUnauthorized):
			return commissionRemittanceReceipt{}, time.Time{}, errRemittanceUnauthorized
		case errors.Is(err, ErrAgreementForbidden):
			return commissionRemittanceReceipt{}, time.Time{}, errRemittanceForbidden
		default:
			return commissionRemittanceReceipt{}, time.Time{}, errRemittanceUnconfirmed
		}
	}
	tx, err := beginAdmittedDatabaseTransaction(ctx, db, false, RuntimeAdmissionSQL)
	if err != nil {
		return commissionRemittanceReceipt{}, time.Time{}, errRemittanceUnconfirmed
	}
	defer tx.Rollback()

	var state string
	err = scanUniqueOwnerRow(ctx, tx,
		`SELECT wlt.record_store_commission_remittance($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
		[]any{cmd.OperationID, cmd.OperationID, cmd.StoreID, standing.OwnerActorID, cmd.ClearanceKind, amount, cmd.EvidenceReference, actor.ActorID, cmd.Reason},
		&state)
	if err != nil {
		var pqErr *pq.Error
		if errors.As(err, &pqErr) && (string(pqErr.Code) == "23505" || string(pqErr.Code) == "23514") {
			return commissionRemittanceReceipt{}, actor.Expires, errRemittanceConflict
		}
		return commissionRemittanceReceipt{}, time.Time{}, errRemittanceUnconfirmed
	}
	if state != "RECORDED" && state != "REPLAYED" {
		return commissionRemittanceReceipt{}, time.Time{}, errRemittanceUnconfirmed
	}
	expires := actor.Expires
	err = commitFinancialTransaction(ctx, actor, func(checkCtx context.Context) error {
		afterActor, afterStanding, authErr := authority.current(checkCtx)
		if authErr != nil {
			return authErr
		}
		if afterActor.ActorID != actor.ActorID || afterStanding != standing {
			return ErrAgreementForbidden
		}
		if afterActor.Expires.Before(expires) {
			expires = afterActor.Expires
		}
		return verifyDatabaseAdmission(checkCtx, tx, RuntimeAdmissionSQL)
	}, tx.Commit)
	if err != nil {
		switch {
		case errors.Is(err, ErrAgreementUnauthorized):
			return commissionRemittanceReceipt{}, time.Time{}, errRemittanceUnauthorized
		case errors.Is(err, ErrAgreementForbidden):
			return commissionRemittanceReceipt{}, time.Time{}, errRemittanceForbidden
		default:
			return commissionRemittanceReceipt{}, time.Time{}, errRemittanceUnconfirmed
		}
	}
	return commissionRemittanceReceipt{
		StoreID:           cmd.StoreID,
		OperationID:       cmd.OperationID,
		ClearanceKind:     cmd.ClearanceKind,
		AmountYER:         cmd.AmountYER,
		Currency:          "YER",
		EvidenceReference: cmd.EvidenceReference,
		State:             state,
	}, expires, nil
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

func mountCommissionRemittanceCommandRoute(mux *walletRoutes, record commissionRemittanceRecorder) {
	mux.mountBrowser("POST /v1/operators/stores/{storeID}/commission-receivables/remittances", browserOperator, walletTargetStore, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "POST")
			failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		auth, admitted := admitAuthorization(r.Header)
		if !admitted {
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		var wire struct {
			OperationID       string `json:"operationId"`
			ClearanceKind     string `json:"clearanceKind"`
			AmountYER         string `json:"amountYer"`
			EvidenceReference string `json:"evidenceReference"`
			Reason            string `json:"reason"`
		}
		if !decodeWalletJSONCommand(ctx, w, r, commissionRemittanceMaxBody, &wire) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		cmd := commissionRemittanceCommand{
			StoreID:           r.PathValue("storeID"),
			OperationID:       wire.OperationID,
			ClearanceKind:     wire.ClearanceKind,
			AmountYER:         wire.AmountYER,
			EvidenceReference: wire.EvidenceReference,
			Reason:            wire.Reason,
		}
		if _, ok := cmd.parseAmount(); !ok {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if record == nil {
			failure(w, http.StatusServiceUnavailable, "REMITTANCE_UNCONFIRMED")
			return
		}
		receipt, expires, err := record(ctx, auth, cmd)
		switch {
		case err == nil:
			reply(w, http.StatusOK, receipt, "REMITTANCE_UNCONFIRMED", ctx, expires)
		case errors.Is(err, errRemittanceInvalid):
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
		case errors.Is(err, errRemittanceUnauthorized):
			failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		case errors.Is(err, errRemittanceForbidden):
			failure(w, http.StatusForbidden, "FORBIDDEN")
		case errors.Is(err, errRemittanceConflict):
			reply(w, http.StatusConflict, map[string]string{"error": "REMITTANCE_CONFLICT"}, "REMITTANCE_UNCONFIRMED", ctx, expires)
		default:
			failure(w, http.StatusServiceUnavailable, "REMITTANCE_UNCONFIRMED")
		}
	})
}
