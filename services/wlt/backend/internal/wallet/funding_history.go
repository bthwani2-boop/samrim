package wallet

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"strings"
	"time"
)

const historyPageSize = 10

type fundingTransaction struct {
	FundingID         string    `json:"fundingId"`
	AmountYER         string    `json:"amountYer"`
	PostedAt          time.Time `json:"postedAt"`
	ReversesFundingID *string   `json:"reversesFundingId,omitempty"`
}

type fundingHistory struct {
	ActorID    string               `json:"actorId"`
	Currency   string               `json:"currency"`
	Items      []fundingTransaction `json:"items"`
	HasMore    bool                 `json:"hasMore"`
	NextCursor *string              `json:"nextCursor"`
}

type historyCursor struct {
	postedAt  time.Time
	fundingID string
}

// The immutable key is the exact PostgreSQL UTC instant and ASCII funding ID.
func (entry fundingTransaction) valid() bool {
	amount, ok := financialdomain.ParseInt64YER(entry.AmountYER)
	return ok && amount > 0 && financialdomain.ValidID(entry.FundingID) &&
		financialdomain.ValidInstant(entry.PostedAt) && entry.PostedAt.Location() == time.UTC &&
		(entry.ReversesFundingID == nil ||
			(financialdomain.ValidID(*entry.ReversesFundingID) && *entry.ReversesFundingID != entry.FundingID))
}

func (entry fundingTransaction) olderThan(cursor historyCursor) bool {
	return entry.PostedAt.Before(cursor.postedAt) ||
		(entry.PostedAt.Equal(cursor.postedAt) && entry.FundingID < cursor.fundingID)
}

func (entry fundingTransaction) key() historyCursor {
	return historyCursor{postedAt: entry.PostedAt, fundingID: entry.FundingID}
}

// Validate the ordered, actor-scoped journal projection, including a SQL
// lookahead when present. A partial page may omit the referenced original,
// but every visible relationship must agree with the immutable ledger.
func validHistoryRows(items []fundingTransaction, boundary *historyCursor, complete bool) bool {
	byID := make(map[string]fundingTransaction, len(items))
	reversed := make(map[string]bool, len(items))
	previous := boundary
	for _, entry := range items {
		_, duplicate := byID[entry.FundingID]
		if !entry.valid() || duplicate || (boundary != nil && entry.FundingID == boundary.fundingID) ||
			(previous != nil && !entry.olderThan(*previous)) {
			return false
		}
		if entry.ReversesFundingID != nil {
			target := *entry.ReversesFundingID
			if reversed[target] {
				return false
			}
			reversed[target] = true
		}
		byID[entry.FundingID] = entry
		key := entry.key()
		previous = &key
	}
	for _, entry := range items {
		if entry.ReversesFundingID == nil {
			continue
		}
		original, visible := byID[*entry.ReversesFundingID]
		if (!visible && complete) || (visible &&
			(original.ReversesFundingID != nil || original.AmountYER != entry.AmountYER ||
				original.PostedAt.After(entry.PostedAt))) {
			return false
		}
	}
	return true
}

// The complete bounded page must agree with the verified scope, canonical
// financial domain and requested keyset boundary before any evidence escapes.
func (page fundingHistory) validFor(actor string, boundary *historyCursor) bool {
	if !validActorID(actor) || page.ActorID != actor || page.Currency != "YER" ||
		page.Items == nil || len(page.Items) > historyPageSize || !validHistoryRows(page.Items, boundary, boundary == nil && !page.HasMore) {
		return false
	}
	if !page.HasMore {
		return page.NextCursor == nil
	}
	return len(page.Items) == historyPageSize && page.NextCursor != nil &&
		*page.NextCursor == makeHistoryCursor(page.Items[historyPageSize-1])
}

// A page cursor is a canonical, bounded ASCII keyset position, not an actor
// selector. Its base64url alphabet needs no query escaping or normalization.
func parseHistoryCursor(raw string) (*historyCursor, error) {
	if raw == "" {
		return nil, nil
	}
	encoded, ok := strings.CutPrefix(raw, "cursor=")
	if !ok || len(encoded) < 20 || len(encoded) > 240 {
		return nil, errors.New("invalid history query")
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || base64.RawURLEncoding.EncodeToString(decoded) != encoded {
		return nil, errors.New("invalid cursor encoding")
	}
	stamp, id, ok := strings.Cut(string(decoded), "|")
	if !ok || !financialdomain.ValidID(id) || !strings.HasSuffix(stamp, "Z") {
		return nil, errors.New("invalid cursor data")
	}
	posted, err := time.Parse(time.RFC3339Nano, stamp)
	if err != nil || !financialdomain.ValidInstant(posted) || posted.UTC().Format(time.RFC3339Nano) != stamp {
		return nil, errors.New("invalid cursor timestamp")
	}
	return &historyCursor{postedAt: posted, fundingID: id}, nil
}

func makeHistoryCursor(entry fundingTransaction) string {
	return base64.RawURLEncoding.EncodeToString([]byte(entry.PostedAt.UTC().Format(time.RFC3339Nano) + "|" + entry.FundingID))
}

// SQL provides one actor-scoped snapshot with a single lookahead row.
// Only the actual eleventh valid older row can establish continuation.
func readFundingHistory(ctx context.Context, db *sql.Tx, actor, role string, boundary *historyCursor) (fundingHistory, error) {
	page := fundingHistory{ActorID: actor, Currency: "YER", Items: make([]fundingTransaction, 0, historyPageSize)}
	var dateArg any
	var idArg string
	if boundary != nil {
		dateArg, idArg = boundary.postedAt, boundary.fundingID
	}
	// The admitted role selects only its owner projection. Both branches bind
	// the same actor and the database applies the same cursor and limit.
	if role != "customer" && role != "captain" {
		return page, errors.New("invalid funding history role")
	}
	rows, err := db.QueryContext(ctx, `SELECT funding_id, amount_yer::text, posted_at, reverses_funding_id
FROM (
    SELECT funding_id, amount_yer, posted_at, reverses_funding_id
    FROM wlt.customer_funding_history WHERE $4::text='customer' AND actor_id=$1
    UNION ALL
    SELECT funding_id, amount_yer, posted_at, reverses_funding_id
    FROM wlt.captain_funding_history WHERE $4::text='captain' AND actor_id=$1
) AS history
WHERE ($2::timestamptz IS NULL OR
    (posted_at, funding_id COLLATE "C") < ($2::timestamptz, $3::text COLLATE "C"))
ORDER BY posted_at DESC, funding_id COLLATE "C" DESC LIMIT 11`, actor, dateArg, idArg, role)
	if err != nil {
		return page, err
	}
	defer rows.Close()
	for rows.Next() {
		var entry fundingTransaction
		if err := rows.Scan(&entry.FundingID, &entry.AmountYER, &entry.PostedAt, &entry.ReversesFundingID); err != nil {
			return page, err
		}
		entry.PostedAt = entry.PostedAt.UTC()
		page.Items = append(page.Items, entry)
		if len(page.Items) > historyPageSize+1 {
			return page, errors.New("oversize funding history")
		}
	}
	if err := rows.Err(); err != nil {
		return page, err
	}
	if !validHistoryRows(page.Items, boundary, boundary == nil && len(page.Items) <= historyPageSize) {
		return page, errors.New("invalid funding history")
	}
	if len(page.Items) == historyPageSize+1 {
		page.Items = page.Items[:historyPageSize]
		page.HasMore = true
		next := makeHistoryCursor(page.Items[historyPageSize-1])
		page.NextCursor = &next
	}
	return page, nil
}
