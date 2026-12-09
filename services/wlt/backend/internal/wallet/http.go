package wallet

import (
	"context"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"net/http"
	"time"
)

type walletAmounts struct{ Posted, Available string }
type balanceReader func(context.Context, string) (walletAmounts, error)
type captainFundingReader func(context.Context, string) (string, error)
type historyReader func(context.Context, string, string, *historyCursor) (fundingHistory, error)

// Both reads and commands use the same configured owner verifier.
func newWalletReadRoutes(peers ownerPeers, balance balanceReader, history historyReader, agreement agreementReader, allocation allocationReader, captainFunding captainFundingReader) *walletRoutes {
	identity := peers.identity
	mux := newWalletRoutes()
	mux.mountBrowser("GET /v1/merchants/stores/{storeID}/commercial-agreement", browserMerchant, walletTargetStore, agreementReadHandler(peers, merchantReview, agreement))
	mux.mountBrowser("GET /v1/operators/stores/{storeID}/commercial-agreement", browserOperator, walletTargetStore, agreementReadHandler(peers, financeReview, agreement))
	mux.mountBrowser("GET /v1/wallets/me", browserCustomer, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "customer", "getCurrentCustomerWalletBalance")
		}, func(ctx context.Context, actorID string) (any, error) {
			value, err := balance(ctx, actorID)
			if err != nil {
				return nil, err
			}
			if !financialdomain.ValidDecimalYER(value.Posted) || !financialdomain.ValidDecimalYER(value.Available) ||
				len(value.Available) > len(value.Posted) ||
				(len(value.Available) == len(value.Posted) && value.Available > value.Posted) {
				return nil, errors.New("invalid wallet balance")
			}
			return struct {
				ActorID      string `json:"actorId"`
				Currency     string `json:"currency"`
				BalanceYER   string `json:"balanceYer"`
				AvailableYER string `json:"availableYer"`
			}{actorID, "YER", value.Posted, value.Available}, nil
		})
	})
	mux.mountBrowser("GET /v1/captains/me/personal-funding", browserCaptain, walletTargetPlain, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		verify := func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "captain", "getCurrentCaptainPersonalFundingBalance")
		}
		serveAuthorizedRead(w, r, verify, func(ctx context.Context, actorID string) (any, error) {
			if captainFunding == nil {
				return nil, errors.New("Captain personal funding unavailable")
			}
			posted, err := captainFunding(ctx, actorID)
			if err != nil {
				return nil, err
			}
			if !financialdomain.ValidDecimalYER(posted) {
				return nil, errors.New("invalid Captain personal funding")
			}
			return struct {
				ActorID                  string `json:"actorId"`
				Currency                 string `json:"currency"`
				PostedPersonalFundingYER string `json:"postedPersonalFundingYer"`
			}{actorID, "YER", posted}, nil
		})
	})
	for _, scope := range []struct{ path, role, operation string }{
		{"/v1/wallets/me/transactions", "customer", "listCurrentCustomerWalletTransactions"},
		{"/v1/captains/me/personal-funding/transactions", "captain", "listCurrentCaptainPersonalFundingTransactions"},
	} {
		verify := func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, scope.role, scope.operation)
		}
		mux.mountBrowser("GET "+scope.path, browserOriginRole(scope.role), walletTargetHistory, func(w http.ResponseWriter, r *http.Request, cursor *historyCursor) {
			serveAuthorizedRead(w, r, verify, func(ctx context.Context, actorID string) (any, error) {
				if history == nil {
					return nil, errors.New("funding history unavailable")
				}
				page, err := history(ctx, actorID, scope.role, cursor)
				if err != nil {
					return nil, err
				}
				if !page.validFor(actorID, cursor) {
					return nil, errors.New("invalid funding history")
				}
				return page, nil
			})
		})
	}
	mux.mountBrowser("GET /v1/wallets/me/order-payment-allocations/{checkoutID}", browserCustomer, walletTargetCheckout, func(w http.ResponseWriter, r *http.Request, _ *historyCursor) {
		checkout := r.PathValue("checkoutID")
		serveAuthorizedRead(w, r, func(ctx context.Context, auth string) (principal, int) {
			return identity.readOperation(ctx, auth, "customer", "getCurrentCustomerOrderPaymentAllocation")
		}, func(ctx context.Context, actor string) (any, error) {
			if allocation == nil {
				return nil, errors.New("allocation read unavailable")
			}
			result, err := allocation(ctx, actor, checkout)
			if err != nil {
				return nil, err
			}
			if !result.validFor(actor, checkout) {
				return nil, errors.New("invalid allocation readback")
			}
			return result, nil
		})
	})
	return mux
}

// The same Identity bearer is verified before and after the PostgreSQL read.
// No caller-supplied actor, role or other query input can choose the ledger scope.
func serveAuthorizedRead(w http.ResponseWriter, r *http.Request, verify func(context.Context, string) (principal, int),
	read func(context.Context, string) (any, error),
) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
		return
	}
	if !admitWalletRead(r) {
		failure(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	auth, admitted := admitAuthorization(r.Header)
	if !admitted {
		failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	if ctx.Err() != nil {
		failure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	actor, status := verify(ctx, auth)
	if status == http.StatusOK {
		// Admit the first observation under the still-independent request
		// lifetime. A cancelled caller or elapsed read budget does not
		// establish expired Identity authority.
		actor, status = reconcilePrincipal(ctx, actor, actor)
	}
	if status != http.StatusOK {
		identityFailure(w, status)
		return
	}
	if read == nil {
		failure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	// All subsequent work belongs to the admitted session and request.
	// Loss of that lifetime prevents dispatch or disclosure; it is not
	// a new definitive Identity rejection.
	ctx, cancelExpiry := context.WithDeadline(ctx, actor.Expires)
	defer cancelExpiry()
	if !financialDisclosureCurrent(ctx, actor.Expires) {
		failure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	result, err := read(ctx, actor.ActorID)
	if err != nil || !financialDisclosureCurrent(ctx, actor.Expires) {
		failure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	current, status := verify(ctx, auth)
	if status != http.StatusOK {
		identityFailure(w, status)
		return
	}
	if current, status = reconcilePrincipal(ctx, actor, current); status != http.StatusOK {
		identityFailure(w, status)
		return
	}
	reply(w, http.StatusOK, result, "OWNER_UNAVAILABLE", ctx, current.Expires)
}
