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

// NewPreparationHandler exposes only the read side of the Order owner. The
// isolated DSH mount owns transport admission; the repository owns row scope.
func NewPreparationHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Type", "application/json")
		fail := func(status int, code string) {
			if status == http.StatusUnauthorized {
				w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
			}
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": code})
		}
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			fail(http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		storeID, orderID := r.PathValue("storeID"), r.PathValue("orderID")
		if r.URL.RawPath != "" || r.URL.RawQuery != "" || !jsonwire.ReadEmpty(r) ||
			!publicid.Valid(storeID) || !orderIDRule.MatchString(orderID) {
			fail(http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		token, ok := identityaccess.Bearer(r.Header)
		if !ok {
			fail(http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		verify := func() (identityaccess.VerifiedActor, bool) {
			actor, err := identity.ResolveCurrentSession(ctx, token)
			switch {
			case ctx.Err() != nil:
				fail(http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			case errors.Is(err, identityaccess.ErrUnauthorized):
				fail(http.StatusUnauthorized, "UNAUTHORIZED")
			case errors.Is(err, identityaccess.ErrForbidden):
				fail(http.StatusForbidden, "FORBIDDEN")
			case err != nil || !identityaccess.ValidActorID(actor.Subject):
				fail(http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			case actor.Role != identityaccess.CustomerRole && actor.Role != identityaccess.MerchantRole:
				fail(http.StatusForbidden, "FORBIDDEN")
			default:
				return actor, true
			}
			return identityaccess.VerifiedActor{}, false
		}
		actor, ok := verify()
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
			fail(http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		current, ok := verify()
		if !ok {
			return
		}
		if current != actor {
			fail(http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		// The purchaser on an Order is immutable. The Merchant's ownership
		// can change during Identity verification, so read its scope afresh.
		if err == nil && actor.Role == identityaccess.MerchantRole {
			progress, err = read()
		}
		if errors.Is(err, ErrOrderScope) {
			fail(http.StatusNotFound, "NOT_FOUND")
			return
		}
		if err != nil || ctx.Err() != nil {
			fail(http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		_ = json.NewEncoder(w).Encode(preparationView{orderID, storeID, progress.Mode, progress.Stage, progress.Version})
	})
}
