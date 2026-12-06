package wallet

import (
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"net/http"
	"path"
	"time"
)

type walletAmounts struct{ Posted, Available string }
type balanceReader func(context.Context, string) (walletAmounts, error)
type captainFundingReader func(context.Context, string) (string, error)
type historyReader func(context.Context, string, string, *historyCursor) (fundingHistory, error)

// Both reads and commands use the same configured owner verifier.
func newWalletReadRoutes(peers agreementPeers, balance balanceReader, history historyReader, agreement agreementReader, allocation allocationReader, captainFunding captainFundingReader) *walletRoutes {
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
			if !decimalYER.MatchString(value.Posted) || !decimalYER.MatchString(value.Available) ||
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
			if !decimalYER.MatchString(posted) {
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

func admitsWalletEnvelope(r *http.Request) bool {
	return r.URL.RawPath == "" && path.Clean(r.URL.Path) == r.URL.Path &&
		r.URL.Fragment == "" &&
		len(r.Header.Values("Content-Encoding")) == 0 &&
		len(r.Header.Values("Trailer")) == 0 && len(r.Trailer) == 0
}

func admitWalletRead(r *http.Request) bool {
	if !admitsWalletEnvelope(r) || r.ContentLength != 0 ||
		len(r.TransferEncoding) != 0 || len(r.Header.Values("Content-Type")) != 0 {
		return false
	}
	if r.Body != nil {
		var probe [1]byte
		if n, err := io.ReadFull(r.Body, probe[:]); n != 0 || err != io.EOF {
			return false
		}
	}
	return admitsWalletEnvelope(r)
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
	if status != http.StatusOK {
		identityFailure(w, status)
		return
	}
	if read == nil {
		failure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	// Do not continue private owner work after the earliest observed
	// session expiry, even when the outer HTTP budget is still available.
	ctx, cancelExpiry := context.WithDeadline(ctx, actor.Expires)
	defer cancelExpiry()
	if ctx.Err() != nil {
		failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
		return
	}
	result, err := read(ctx, actor.ActorID)
	if err != nil || ctx.Err() != nil {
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

func failure(w http.ResponseWriter, status int, code string) {
	reply(w, status, map[string]string{"error": code}, "OWNER_UNAVAILABLE", nil, time.Time{})
}

func identityFailure(w http.ResponseWriter, status int) {
	switch status {
	case http.StatusUnauthorized:
		failure(w, status, "UNAUTHORIZED")
	case http.StatusForbidden:
		failure(w, status, "FORBIDDEN")
	default:
		failure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	}
}

// Encode the complete strict owner document before committing a status.
// The caller owns its unavailable/unknown outcome: a failed command receipt
// never proves that the underlying financial effect was rejected or rolled back.
// Bound every private success or conflict to the earliest admitted owner and
// request deadline, including response encoding. No public error can extend it.
func financialDisclosureDeadline(ctx context.Context, expires time.Time) time.Time {
	if deadline, ok := ctx.Deadline(); ok && deadline.Before(expires) {
		return deadline
	}
	return expires
}

func financialDisclosureCurrent(ctx context.Context, expires time.Time) bool {
	return ctx != nil && !expires.IsZero() && ctx.Err() == nil && time.Now().Before(financialDisclosureDeadline(ctx, expires))
}

func reply(w http.ResponseWriter, status int, body any, unavailableCode string, ctx context.Context, expires time.Time) {
	encoded, err := json.Marshal(body)
	if err != nil || ((status == http.StatusOK || status == http.StatusConflict) && !financialDisclosureCurrent(ctx, expires)) {
		status = http.StatusServiceUnavailable
		// Every caller supplies a fixed owner-defined ASCII error code.
		encoded = []byte(`{"error":"` + unavailableCode + `"}`)
	}
	headers := w.Header()
	headers.Set("Cache-Control", "no-store")
	headers.Set("Content-Type", "application/json")
	headers.Set("X-Content-Type-Options", "nosniff")
	headers.Del("WWW-Authenticate")
	if status == http.StatusUnauthorized {
		headers.Set("WWW-Authenticate", `Bearer realm="wlt"`)
	}
	w.WriteHeader(status)
	_, _ = w.Write(append(encoded, '\n'))
}
