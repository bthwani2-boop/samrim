// Package notifications owns DSH actor-scoped notification intent readback and acknowledgement.
package notifications

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

const PageSize = 20

var (
	ErrInvalid     = errors.New("INVALID_REQUEST")
	ErrNotFound    = errors.New("NOT_FOUND")
	ErrUnavailable = errors.New("OWNER_UNAVAILABLE")
	orderReadyRule = regexp.MustCompile("^order-ready-[a-f0-9]{32}$")
)

const orderReadyKind = "ORDER_READY"

type Item struct {
	ID         string `json:"id"`
	Kind       string `json:"kind"`
	OccurredAt string `json:"occurredAt"`
	Read       bool   `json:"read"`
}
type Page struct {
	ActorID     string `json:"actorId"`
	Items       []Item `json:"items"`
	UnreadCount int64  `json:"unreadCount"`
	NextCursor  string `json:"nextCursor,omitempty"`
}
type Receipt struct {
	ActorID string `json:"actorId"`
	ID      string `json:"id"`
	Read    bool   `json:"read"`
}
type Repository struct {
	db     *sql.DB
	schema string
}

func NewRepository(db *sql.DB, schema string) (*Repository, error) {
	if db == nil || !ownerschema.Isolated(schema) {
		return nil, ErrInvalid
	}
	return &Repository{db: db, schema: schema}, nil
}
func validID(id string) bool {
	if orderReadyRule.MatchString(id) {
		return true
	}
	raw, found := strings.CutPrefix(id, "captain-standing-")
	if !found {
		return false
	}
	v, valid := jsonwire.ParseCanonicalNonnegativeInt64(raw)
	return valid && v >= 2
}
func validItemKind(id, kind string) bool {
	if strings.HasPrefix(id, "order-ready-") {
		return kind == orderReadyKind
	}
	return kind == "CAPTAIN_STANDING_APPROVED" || kind == "CAPTAIN_STANDING_SUSPENDED" || kind == "CAPTAIN_STANDING_REVOKED"
}

const stampLayout = "2006-01-02T15:04:05.000000Z"

func inboxActor(actor identityaccess.VerifiedActor) bool {
	return identityaccess.ValidActorID(actor.Subject) && (actor.Role == identityaccess.CustomerRole || actor.Role == identityaccess.CaptainRole)
}

func orderReadinessVisible(actor identityaccess.VerifiedActor, includeOrders bool) bool {
	return includeOrders && actor.Role == identityaccess.CustomerRole
}

// The owner projection admits the complete ordered snapshot, including its
// optional SQL lookahead. A timestamp is compared only after admitting its
// exact canonical UTC representation; ASCII identifiers use the SQL C order.
func validItems(items []Item, after string, seeOrders bool, unreadCount int64, complete bool) bool {
	if items == nil || len(items) > PageSize+1 || !jsonwire.ValidCounter(unreadCount) {
		return false
	}
	seen := make(map[string]struct{}, len(items))
	var unread int64
	for i, item := range items {
		stamp, err := time.Parse(stampLayout, item.OccurredAt)
		_, duplicate := seen[item.ID]
		if !validID(item.ID) || !validItemKind(item.ID, item.Kind) ||
			(!seeOrders && item.Kind == orderReadyKind) || duplicate || item.ID == after ||
			err != nil || stamp.Year() < 1 || stamp.Year() > 9999 ||
			stamp.Format(stampLayout) != item.OccurredAt {
			return false
		}
		if i > 0 {
			previous := items[i-1]
			if item.OccurredAt > previous.OccurredAt ||
				(item.OccurredAt == previous.OccurredAt && item.ID >= previous.ID) {
				return false
			}
		}
		seen[item.ID] = struct{}{}
		if !item.Read {
			unread++
		}
	}
	return unread <= unreadCount && (!complete || unread == unreadCount)
}

// The same projection law is used at persistence and the final HTTP trust
// boundary. Only a first page without continuation represents the entire inbox.
func (p Page) validFor(actor identityaccess.VerifiedActor, after string, includeOrders bool) bool {
	if !inboxActor(actor) || p.ActorID != actor.Subject ||
		(after != "" && !validID(after)) || len(p.Items) > PageSize ||
		!validItems(p.Items, after, orderReadinessVisible(actor, includeOrders), p.UnreadCount, after == "" && p.NextCursor == "") {
		return false
	}
	return p.NextCursor == "" ||
		(len(p.Items) == PageSize && p.NextCursor == p.Items[PageSize-1].ID)
}

func (r *Repository) List(ctx context.Context, actor identityaccess.VerifiedActor, after string, includeOrders bool) (Page, error) {
	if r == nil || r.db == nil || !inboxActor(actor) || (after != "" && !validID(after)) {
		return Page{}, ErrInvalid
	}
	seeOrders := orderReadinessVisible(actor, includeOrders)
	// One read-only snapshot for the total, anchor and bounded page.
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return Page{}, ErrUnavailable
	}
	defer tx.Rollback()
	if err = ownerschema.BindTransaction(ctx, tx, r.schema); err != nil {
		return Page{}, ErrUnavailable
	}
	p := Page{ActorID: actor.Subject, Items: []Item{}}
	var at any
	if after != "" {
		var anchor time.Time
		err = tx.QueryRowContext(ctx, "SELECT occurred_at FROM actor_notifications WHERE recipient_actor_id=$1 AND event_id=$2 AND ($3 OR kind<>'ORDER_READY')", actor.Subject, after, seeOrders).Scan(&anchor)
		if errors.Is(err, sql.ErrNoRows) {
			return Page{}, ErrInvalid
		}
		if err != nil {
			return Page{}, ErrUnavailable
		}
		at = anchor
	}
	if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM actor_notifications WHERE recipient_actor_id=$1 AND read_at IS NULL AND ($2 OR kind<>'ORDER_READY')", actor.Subject, seeOrders).Scan(&p.UnreadCount); err != nil || !jsonwire.ValidCounter(p.UnreadCount) {
		return Page{}, ErrUnavailable
	}
	rows, err := tx.QueryContext(ctx, "SELECT event_id,kind,occurred_at,read_at IS NOT NULL FROM actor_notifications"+
		" WHERE recipient_actor_id=$1 AND ($4 OR kind<>'ORDER_READY') AND ($2::timestamptz IS NULL OR (occurred_at,event_id COLLATE \"C\") < ($2::timestamptz,$3::text COLLATE \"C\")) ORDER BY occurred_at DESC,event_id COLLATE \"C\" DESC LIMIT 21", actor.Subject, at, after, seeOrders)
	if err != nil {
		return Page{}, ErrUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		var item Item
		var stamp time.Time
		if rows.Scan(&item.ID, &item.Kind, &stamp, &item.Read) != nil {
			return Page{}, ErrUnavailable
		}
		stamp = stamp.UTC()
		if stamp.Year() < 1 || stamp.Year() > 9999 || stamp.Nanosecond()%1000 != 0 {
			return Page{}, ErrUnavailable
		}
		item.OccurredAt = stamp.Format(stampLayout)
		p.Items = append(p.Items, item)
		if len(p.Items) > PageSize+1 {
			return Page{}, ErrUnavailable
		}
	}
	if rows.Err() != nil || rows.Close() != nil ||
		!validItems(p.Items, after, seeOrders, p.UnreadCount, after == "" && len(p.Items) <= PageSize) {
		return Page{}, ErrUnavailable
	}
	if len(p.Items) > PageSize {
		p.Items = p.Items[:PageSize]
		p.NextCursor = p.Items[PageSize-1].ID
	}
	if tx.Commit() != nil {
		return Page{}, ErrUnavailable
	}
	return p, nil
}

// recipientAuthorityError records a known rejection before any commit
// attempt. Only this transaction owner may classify that boundary.
type recipientAuthorityError struct{ cause error }

func (e *recipientAuthorityError) Error() string { return "recipient authority rejected before commit" }
func (e *recipientAuthorityError) Unwrap() error { return e.cause }

func (r *Repository) MarkRead(ctx context.Context, actor identityaccess.VerifiedActor, id string, confirmRecipient func(context.Context) error) (Receipt, error) {
	if r == nil || r.db == nil || !inboxActor(actor) || !validID(id) || confirmRecipient == nil {
		return Receipt{}, ErrInvalid
	}
	if actor.Role != identityaccess.CustomerRole && strings.HasPrefix(id, "order-ready-") {
		return Receipt{}, ErrNotFound
	}
	// The initial acknowledgement and its receipt share one bound owner
	// transaction. READ COMMITTED lets a concurrent retry read the winner
	// after UPDATE rechecks the immutable first-receipt predicate.
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return Receipt{}, ErrUnavailable
	}
	defer tx.Rollback()
	if err = ownerschema.BindTransaction(ctx, tx, r.schema); err != nil {
		return Receipt{}, ErrUnavailable
	}
	result, err := tx.ExecContext(ctx, "UPDATE actor_notifications SET read_at=GREATEST(occurred_at,clock_timestamp()) WHERE recipient_actor_id=$1 AND event_id=$2 AND read_at IS NULL", actor.Subject, id)
	if err != nil {
		return Receipt{}, ErrUnavailable
	}
	n, err := result.RowsAffected()
	if err != nil || n < 0 || n > 1 {
		return Receipt{}, ErrUnavailable
	}
	var receipt Receipt
	err = tx.QueryRowContext(ctx, "SELECT recipient_actor_id,event_id,read_at IS NOT NULL FROM actor_notifications WHERE recipient_actor_id=$1 AND event_id=$2", actor.Subject, id).Scan(&receipt.ActorID, &receipt.ID, &receipt.Read)
	if n == 0 && errors.Is(err, sql.ErrNoRows) {
		return Receipt{}, ErrNotFound
	}
	if err != nil || receipt.ActorID != actor.Subject || receipt.ID != id || !receipt.Read {
		return Receipt{}, ErrUnavailable
	}
	// Keep the tentative receipt in this transaction until Identity
	// confirms the same recipient and role. A refusal rolls back the
	// first acknowledgement; even an idempotent replay must be current.
	if err = ctx.Err(); err == nil {
		err = confirmRecipient(ctx)
	}
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		return Receipt{}, &recipientAuthorityError{cause: err}
	}
	// After a commit attempt, failure is deliberately not a rollback claim.
	if tx.Commit() != nil {
		return Receipt{}, ErrUnavailable
	}
	return receipt, nil
}
