// Package notifications owns DSH actor-scoped notification intent readback and acknowledgement.
package notifications

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strconv"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/lib/pq"
)

const PageSize = 20

var (
	ErrInvalid     = errors.New("INVALID_REQUEST")
	ErrNotFound    = errors.New("NOT_FOUND")
	ErrUnavailable = errors.New("OWNER_UNAVAILABLE")
	schemaRule     = regexp.MustCompile("^dsh_test_[a-z0-9_]+$")
	idRule         = regexp.MustCompile("^captain-standing-[1-9][0-9]{0,18}$")
)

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
	db    *sql.DB
	table string
}

func NewRepository(db *sql.DB, schema string) (*Repository, error) {
	if db == nil || len(schema) > 63 || !schemaRule.MatchString(schema) {
		return nil, ErrInvalid
	}
	return &Repository{db: db, table: pq.QuoteIdentifier(schema) + ".actor_notifications"}, nil
}
func validID(id string) bool {
	if !idRule.MatchString(id) {
		return false
	}
	v, err := strconv.ParseInt(id[len("captain-standing-"):], 10, 64)
	return err == nil && v >= 2
}
func validKind(kind string) bool {
	return kind == "CAPTAIN_STANDING_APPROVED" || kind == "CAPTAIN_STANDING_SUSPENDED" || kind == "CAPTAIN_STANDING_REVOKED"
}

const stampLayout = "2006-01-02T15:04:05.000000Z"

func (r *Repository) List(ctx context.Context, actor, after string) (Page, error) {
	if r == nil || r.db == nil || !identityaccess.ValidActorID(actor) || (after != "" && !validID(after)) {
		return Page{}, ErrInvalid
	}
	// One read-only snapshot for the total, anchor and bounded page.
	tx, err := r.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return Page{}, ErrUnavailable
	}
	defer tx.Rollback()
	p := Page{ActorID: actor, Items: []Item{}}
	var at any
	if after != "" {
		var anchor time.Time
		err = tx.QueryRowContext(ctx, "SELECT occurred_at FROM "+r.table+" WHERE recipient_actor_id=$1 AND event_id=$2", actor, after).Scan(&anchor)
		if errors.Is(err, sql.ErrNoRows) {
			return Page{}, ErrInvalid
		}
		if err != nil {
			return Page{}, ErrUnavailable
		}
		at = anchor
	}
	if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM "+r.table+" WHERE recipient_actor_id=$1 AND read_at IS NULL", actor).Scan(&p.UnreadCount); err != nil || p.UnreadCount < 0 || p.UnreadCount > 9007199254740991 {
		return Page{}, ErrUnavailable
	}
	rows, err := tx.QueryContext(ctx, "SELECT event_id,kind,occurred_at,read_at IS NOT NULL FROM "+r.table+
		" WHERE recipient_actor_id=$1 AND ($2::timestamptz IS NULL OR (occurred_at,event_id COLLATE \"C\") < ($2::timestamptz,$3::text COLLATE \"C\")) ORDER BY occurred_at DESC,event_id COLLATE \"C\" DESC LIMIT 21", actor, at, after)
	if err != nil {
		return Page{}, ErrUnavailable
	}
	defer rows.Close()
	for rows.Next() {
		var item Item
		var stamp time.Time
		if rows.Scan(&item.ID, &item.Kind, &stamp, &item.Read) != nil || !validID(item.ID) || !validKind(item.Kind) || stamp.Year() < 1 || stamp.Year() > 9999 || stamp.Nanosecond()%1000 != 0 {
			return Page{}, ErrUnavailable
		}
		item.OccurredAt = stamp.UTC().Format(stampLayout)
		p.Items = append(p.Items, item)
	}
	if rows.Err() != nil || rows.Close() != nil {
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

func (r *Repository) MarkRead(ctx context.Context, actor, id string) (Receipt, error) {
	if r == nil || r.db == nil || !identityaccess.ValidActorID(actor) || !validID(id) {
		return Receipt{}, ErrInvalid
	}
	result, err := r.db.ExecContext(ctx, "UPDATE "+r.table+" SET read_at=GREATEST(occurred_at,clock_timestamp()) WHERE recipient_actor_id=$1 AND event_id=$2 AND read_at IS NULL", actor, id)
	if err != nil {
		return Receipt{}, ErrUnavailable
	}
	n, err := result.RowsAffected()
	if err != nil || n > 1 {
		return Receipt{}, ErrUnavailable
	}
	if n == 0 {
		var read bool
		err = r.db.QueryRowContext(ctx, "SELECT read_at IS NOT NULL FROM "+r.table+" WHERE recipient_actor_id=$1 AND event_id=$2", actor, id).Scan(&read)
		if errors.Is(err, sql.ErrNoRows) {
			return Receipt{}, ErrNotFound
		}
		if err != nil || !read {
			return Receipt{}, ErrUnavailable
		}
	}
	return Receipt{ActorID: actor, ID: id, Read: true}, nil
}
