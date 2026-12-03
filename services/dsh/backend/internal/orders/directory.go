package orders

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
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
	// Use the existing transaction-local namespace owner. All directory
	// statements are constant SQL and all selectors are bound values.
	if err := ownerschema.BindTransaction(ctx, tx, schema); err != nil {
		return directoryPage{}, err
	}
	customer := actor.Role == identityaccess.CustomerRole
	scope := actor.Subject
	switch actor.Role {
	case identityaccess.CustomerRole:
		if storeID != "" {
			return directoryPage{}, ErrInvalidCommand
		}
	case identityaccess.MerchantRole:
		if !publicid.Valid(storeID) {
			return directoryPage{}, ErrInvalidCommand
		}
		var found int
		err := tx.QueryRowContext(ctx, "SELECT 1 FROM stores WHERE id=$1 AND owner_actor_id=$2", storeID, actor.Subject).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return directoryPage{}, ErrOrderScope
		}
		if err != nil {
			return directoryPage{}, err
		}
		scope = storeID
	default:
		return directoryPage{}, ErrInvalidCommand
	}
	const directoryScope = " FROM orders o JOIN checkout_intents i USING(checkout_id)" +
		" WHERE (($1::boolean AND i.actor_id=$2) OR (NOT $1::boolean AND i.store_id=$2))"
	var cursorTime time.Time
	if after != "" {
		err := tx.QueryRowContext(ctx, "SELECT o.confirmed_at"+directoryScope+" AND o.order_id=$3", customer, scope, after).Scan(&cursorTime)
		if errors.Is(err, sql.ErrNoRows) {
			return directoryPage{}, ErrOrderScope
		}
		if err != nil {
			return directoryPage{}, err
		}
	}
	rows, err := tx.QueryContext(ctx, "SELECT o.order_id,i.store_id,o.confirmed_at"+directoryScope+
		" AND ($3='' OR (o.confirmed_at,o.order_id COLLATE \"C\")<($4::timestamptz,$3::text COLLATE \"C\"))"+
		" ORDER BY o.confirmed_at DESC,o.order_id COLLATE \"C\" DESC LIMIT $5", customer, scope, after, cursorTime, directoryPageSize+1)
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
