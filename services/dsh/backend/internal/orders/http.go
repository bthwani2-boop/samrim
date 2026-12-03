package orders

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
)

const PreparationPath = "/v1/stores/{storeID}/orders/{orderID}/preparation"

type sessionResolver interface {
	ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error)
}

type preparationView struct {
	OrderID         string          `json:"orderId"`
	StoreID         string          `json:"storeId"`
	FulfillmentMode FulfillmentMode `json:"fulfillmentMode"`
	Stage           Stage           `json:"stage"`
	Version         int64           `json:"version"`
}

func prepareOrderRead(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "application/json")
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		orderReadFailure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
		return false
	}
	if r.URL.RawPath != "" || !jsonwire.ReadEmpty(r) {
		orderReadFailure(w, http.StatusBadRequest, "INVALID_REQUEST")
		return false
	}
	return true
}

func orderReadFailure(w http.ResponseWriter, status int, code string) {
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": code})
}

func verifyOrderViewer(ctx context.Context, w http.ResponseWriter, identity sessionResolver, token string) (identityaccess.VerifiedActor, bool) {
	actor, err := identity.ResolveCurrentSession(ctx, token)
	switch {
	case ctx.Err() != nil:
		orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	case errors.Is(err, identityaccess.ErrUnauthorized):
		orderReadFailure(w, http.StatusUnauthorized, "UNAUTHORIZED")
	case errors.Is(err, identityaccess.ErrForbidden):
		orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
	case err != nil || !identityaccess.ValidActorID(actor.Subject):
		orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	case actor.Role != identityaccess.CustomerRole && actor.Role != identityaccess.MerchantRole:
		orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
	default:
		return actor, true
	}
	return identityaccess.VerifiedActor{}, false
}

// NewPreparationHandler exposes only the read side of the Order owner. The
// isolated DSH mount owns transport admission; the repository owns row scope.
func NewPreparationHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !prepareOrderRead(w, r) {
			return
		}
		storeID, orderID := r.PathValue("storeID"), r.PathValue("orderID")
		if r.URL.RawQuery != "" || !publicid.Valid(storeID) || !orderIDRule.MatchString(orderID) {
			orderReadFailure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		token, ok := identityaccess.Bearer(r.Header)
		if !ok {
			orderReadFailure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		actor, ok := verifyOrderViewer(ctx, w, identity, token)
		if !ok {
			return
		}
		read := func() (Progress, error) {
			tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
			if err != nil {
				return Progress{}, err
			}
			defer tx.Rollback()
			progress, err := ReadProgress(ctx, tx, schema, orderID, storeID, actor)
			if err != nil {
				return Progress{}, err
			}
			return progress, tx.Commit()
		}
		progress, err := read()
		if err != nil && !errors.Is(err, ErrOrderScope) {
			orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		current, ok := verifyOrderViewer(ctx, w, identity, token)
		if !ok {
			return
		}
		if current != actor {
			orderReadFailure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		// The purchaser on an Order is immutable. The Merchant's ownership
		// can change during Identity verification, so read its scope afresh.
		if err == nil && actor.Role == identityaccess.MerchantRole {
			progress, err = read()
		}
		if errors.Is(err, ErrOrderScope) {
			orderReadFailure(w, http.StatusNotFound, "NOT_FOUND")
			return
		}
		if err != nil || ctx.Err() != nil {
			orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		_ = json.NewEncoder(w).Encode(preparationView{orderID, storeID, progress.Mode, progress.Stage, progress.Version})
	})
}
