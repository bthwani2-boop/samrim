package wallet

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
)

type allocationReader func(context.Context, string, string) (allocationReadback, error)

type allocationReadback struct {
	ActorID    string             `json:"actorId"`
	CheckoutID string             `json:"checkoutId"`
	Allocation *paymentAllocation `json:"allocation"`
}

type paymentAllocation struct {
	StoreID   string `json:"storeId"`
	Method    string `json:"method"`
	TotalYER  string `json:"totalYer"`
	WalletYER string `json:"walletYer"`
	CashYER   string `json:"cashYer"`
	Currency  string `json:"currency"`
	State     string `json:"state"`
}

// Readback is recovery evidence, never authority to allocate, release or charge.
// Check the complete owner projection against the verified request and exact
// bigint domain before returning it to any consumer, including absence.
func (r allocationReadback) validFor(actor, checkout string) bool {
	if !validActorID(actor) || !fundingIDPattern.MatchString(checkout) ||
		r.ActorID != actor || r.CheckoutID != checkout {
		return false
	}
	a := r.Allocation
	if a == nil {
		return true
	}
	if !storeIDRule.MatchString(a.StoreID) || a.Currency != "YER" ||
		(a.State != "ALLOCATED" && a.State != "RELEASED") {
		return false
	}
	total, totalOK := parseInt64YER(a.TotalYER)
	wallet, walletOK := parseInt64YER(a.WalletYER)
	cash, cashOK := parseInt64YER(a.CashYER)
	// Subtraction after range admission avoids overflowing wallet + cash.
	if !totalOK || !walletOK || !cashOK || total == 0 ||
		wallet > total || cash != total-wallet {
		return false
	}
	switch a.Method {
	case "COD":
		return wallet == 0
	case "WALLET":
		return cash == 0
	case "MIXED":
		return wallet > 0 && cash > 0
	default:
		return false
	}
}

func parseInt64YER(raw string) (int64, bool) {
	if !decimalYER.MatchString(raw) {
		return 0, false
	}
	amount, err := strconv.ParseInt(raw, 10, 64)
	return amount, err == nil
}

// Absent and another Customer's checkout have identical owner read semantics.
// The allocation and release are read in one PostgreSQL statement/snapshot.
func readOrderPaymentAllocation(ctx context.Context, db *sql.Tx, actor, checkout string) (allocationReadback, error) {
	result := allocationReadback{ActorID: actor, CheckoutID: checkout}
	var a paymentAllocation
	err := scanUniqueOwnerRow(ctx, db, `SELECT store_id,method,total_yer::text,wallet_yer::text,cash_yer::text,currency,state
		FROM wlt.customer_order_payment_readback WHERE actor_id=$1 AND checkout_id=$2 LIMIT 2`,
		[]any{actor, checkout}, &a.StoreID, &a.Method, &a.TotalYER, &a.WalletYER, &a.CashYER, &a.Currency, &a.State)
	if errors.Is(err, sql.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return result, err
	}
	result.Allocation = &a
	return result, nil
}
