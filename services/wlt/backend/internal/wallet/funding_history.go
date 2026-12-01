package wallet

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"regexp"
	"strings"
	"time"
)

const historyPageSize = 10

const historySQL = `SELECT funding_id, amount_yer::text, posted_at, reverses_funding_id
    FROM wlt.customer_funding_history
    WHERE actor_id = $1 AND ($2::timestamptz IS NULL OR
        (posted_at, funding_id COLLATE "C") < ($2::timestamptz, $3::text COLLATE "C"))
    ORDER BY posted_at DESC, funding_id COLLATE "C" DESC LIMIT 11`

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

var fundingIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)

// The immutable key is the exact PostgreSQL UTC instant and ASCII funding ID.
func (entry fundingTransaction) valid() bool {
	amount, ok := allocationAmount(entry.AmountYER)
	return ok && amount > 0 && fundingIDPattern.MatchString(entry.FundingID) &&
		validFinancialInstant(entry.PostedAt) && entry.PostedAt.Location() == time.UTC &&
		(entry.ReversesFundingID == nil ||
			(fundingIDPattern.MatchString(*entry.ReversesFundingID) && *entry.ReversesFundingID != entry.FundingID))
}

func (entry fundingTransaction) olderThan(cursor historyCursor) bool {
	return entry.PostedAt.Before(cursor.postedAt) ||
		(entry.PostedAt.Equal(cursor.postedAt) && entry.FundingID < cursor.fundingID)
}

func (entry fundingTransaction) key() historyCursor {
	return historyCursor{postedAt: entry.PostedAt, fundingID: entry.FundingID}
}

// The complete bounded page must agree with the verified scope, canonical
// financial domain and requested keyset boundary before any evidence escapes.
func (page fundingHistory) validFor(actor string, boundary *historyCursor) bool {
	if !validActorID(actor) || page.ActorID != actor || page.Currency != "YER" ||
		page.Items == nil || len(page.Items) > historyPageSize {
		return false
	}
	seen := make(map[string]bool, len(page.Items)+1)
	previous := boundary
	if boundary != nil {
		seen[boundary.fundingID] = true
	}
	for _, entry := range page.Items {
		if !entry.valid() || seen[entry.FundingID] || (previous != nil && !entry.olderThan(*previous)) {
			return false
		}
		seen[entry.FundingID] = true
		key := entry.key()
		previous = &key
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
	if !ok || !fundingIDPattern.MatchString(id) || !strings.HasSuffix(stamp, "Z") {
		return nil, errors.New("invalid cursor data")
	}
	posted, err := time.Parse(time.RFC3339Nano, stamp)
	if err != nil || !validFinancialInstant(posted) || posted.UTC().Format(time.RFC3339Nano) != stamp {
		return nil, errors.New("invalid cursor timestamp")
	}
	return &historyCursor{postedAt: posted, fundingID: id}, nil
}

func makeHistoryCursor(entry fundingTransaction) string {
	return base64.RawURLEncoding.EncodeToString([]byte(entry.PostedAt.UTC().Format(time.RFC3339Nano) + "|" + entry.FundingID))
}

// SQL provides one actor-scoped snapshot with a single lookahead row.
// Only the actual eleventh valid older row can establish continuation.
func readFundingHistory(ctx context.Context, db *sql.DB, actor string, boundary *historyCursor) (fundingHistory, error) {
	page := fundingHistory{ActorID: actor, Currency: "YER", Items: make([]fundingTransaction, 0, historyPageSize)}
	var dateArg any
	var idArg string
	if boundary != nil {
		dateArg, idArg = boundary.postedAt, boundary.fundingID
	}
	rows, err := db.QueryContext(ctx, historySQL, actor, dateArg, idArg)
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
		if len(page.Items) == historyPageSize {
			last := page.Items[historyPageSize-1]
			if page.HasMore || !entry.valid() || !entry.olderThan(last.key()) ||
				(boundary != nil && entry.FundingID == boundary.fundingID) {
				return page, errors.New("invalid funding lookahead")
			}
			for _, item := range page.Items {
				if item.FundingID == entry.FundingID {
					return page, errors.New("duplicate funding lookahead")
				}
			}
			page.HasMore = true
			next := makeHistoryCursor(last)
			page.NextCursor = &next
			continue
		}
		page.Items = append(page.Items, entry)
	}
	return page, rows.Err()
}
