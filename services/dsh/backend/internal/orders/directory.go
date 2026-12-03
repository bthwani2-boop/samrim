package orders

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

const CustomerDirectoryPath = "/v1/customers/me/orders"
const MerchantDirectoryPath = "/v1/stores/{storeID}/orders"
const directoryPageSize = 20

type directoryEntry struct {
	OrderID     string    `json:"orderId"`
	StoreID     string    `json:"storeId"`
	ConfirmedAt time.Time `json:"confirmedAt"`
}

type directoryPage struct {
	ActorID    string           `json:"actorId"`
	StoreID    string           `json:"storeId,omitempty"`
	Orders     []directoryEntry `json:"orders"`
	NextCursor string           `json:"nextCursor,omitempty"`
}

// Resolve the scope, cursor and page in one owner snapshot. A Merchant's
// empty Store is distinguishable from an inaccessible Store only to its owner.
func readDirectory(ctx context.Context, db *sql.DB, schema string, actor identityaccess.VerifiedActor, storeID, after string) (directoryPage, error) {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return directoryPage{}, err
	}
	defer tx.Rollback()
	if err := admitOrderTransaction(ctx, tx, schema, false); err != nil {
		return directoryPage{}, err
	}
	prefix := pq.QuoteIdentifier(schema)
	base := " FROM " + prefix + ".orders o JOIN " + prefix + ".checkout_intents i USING(checkout_id)"
	scope := actor.Subject
	switch actor.Role {
	case identityaccess.CustomerRole:
		if storeID != "" {
			return directoryPage{}, ErrInvalidCommand
		}
		base += " WHERE i.actor_id=$1"
	case identityaccess.MerchantRole:
		if !publicid.Valid(storeID) {
			return directoryPage{}, ErrInvalidCommand
		}
		var found int
		err := tx.QueryRowContext(ctx, "SELECT 1 FROM "+prefix+".stores WHERE id=$1 AND owner_actor_id=$2", storeID, actor.Subject).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return directoryPage{}, ErrOrderScope
		}
		if err != nil {
			return directoryPage{}, err
		}
		scope = storeID
		base += " WHERE i.store_id=$1"
	default:
		return directoryPage{}, ErrInvalidCommand
	}
	var cursorTime time.Time
	if after != "" {
		err := tx.QueryRowContext(ctx, "SELECT o.confirmed_at"+base+" AND o.order_id=$2", scope, after).Scan(&cursorTime)
		if errors.Is(err, sql.ErrNoRows) {
			return directoryPage{}, ErrOrderScope
		}
		if err != nil {
			return directoryPage{}, err
		}
	}
	rows, err := tx.QueryContext(ctx, "SELECT o.order_id,i.store_id,o.confirmed_at"+base+
		" AND ($2='' OR (o.confirmed_at,o.order_id COLLATE \"C\")<($3::timestamptz,$2::text COLLATE \"C\"))"+
		" ORDER BY o.confirmed_at DESC,o.order_id COLLATE \"C\" DESC LIMIT $4", scope, after, cursorTime, directoryPageSize+1)
	if err != nil {
		return directoryPage{}, err
	}
	defer rows.Close()
	page := directoryPage{ActorID: actor.Subject, StoreID: storeID, Orders: make([]directoryEntry, 0, directoryPageSize+1)}
	for rows.Next() {
		var item directoryEntry
		if err := rows.Scan(&item.OrderID, &item.StoreID, &item.ConfirmedAt); err != nil {
			return directoryPage{}, err
		}
		item.ConfirmedAt = item.ConfirmedAt.UTC()
		if !orderIDRule.MatchString(item.OrderID) || !publicid.Valid(item.StoreID) ||
			(storeID != "" && item.StoreID != storeID) ||
			item.ConfirmedAt.Year() < 1 || item.ConfirmedAt.Year() > 9999 {
			return directoryPage{}, ErrInvalidProgress
		}
		page.Orders = append(page.Orders, item)
	}
	if err := rows.Err(); err != nil {
		return directoryPage{}, err
	}
	if len(page.Orders) > directoryPageSize {
		page.Orders = page.Orders[:directoryPageSize]
		page.NextCursor = page.Orders[directoryPageSize-1].OrderID
	}
	return page, tx.Commit()
}

func NewCustomerDirectoryHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return newDirectoryHandler(db, schema, identity, identityaccess.CustomerRole)
}

func NewMerchantDirectoryHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return newDirectoryHandler(db, schema, identity, identityaccess.MerchantRole)
}

func newDirectoryHandler(db *sql.DB, schema string, identity sessionResolver, role identityaccess.ActorRole) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !prepareOrderRead(w, r) {
			return
		}
		storeID := r.PathValue("storeID")
		if r.URL.ForceQuery || (role == identityaccess.MerchantRole && !publicid.Valid(storeID)) {
			orderReadFailure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		after := ""
		if r.URL.RawQuery != "" {
			value, ok := strings.CutPrefix(r.URL.RawQuery, "after=")
			if !ok || !orderIDRule.MatchString(value) {
				orderReadFailure(w, http.StatusBadRequest, "INVALID_REQUEST")
				return
			}
			after = value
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
		if actor.Role != role {
			orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
			return
		}
		read := func() (directoryPage, error) { return readDirectory(ctx, db, schema, actor, storeID, after) }
		page, err := read()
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
		// Store ownership is mutable, unlike the purchasing Customer on an Order.
		if err == nil && role == identityaccess.MerchantRole {
			page, err = read()
		}
		if errors.Is(err, ErrOrderScope) {
			orderReadFailure(w, http.StatusNotFound, "NOT_FOUND")
			return
		}
		if err != nil || ctx.Err() != nil {
			orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		_ = json.NewEncoder(w).Encode(page)
	})
}
