package wallet

import (
	"encoding/base64"
	"errors"
	"regexp"
	"strings"
	"time"
)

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

// A funding position must be exactly representable by the PostgreSQL
// timestamptz owner and by the UTC RFC 3339 response. Do not round a cursor:
// rounding changes the exclusive tuple boundary, including its ID tie-break.
func validFundingInstant(at time.Time) bool {
	at = at.UTC()
	return !at.IsZero() && at.Year() >= 1 && at.Year() <= 9999 && at.Nanosecond()%1000 == 0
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
	if err != nil || !validFundingInstant(posted) || posted.UTC().Format(time.RFC3339Nano) != stamp {
		return nil, errors.New("invalid cursor timestamp")
	}
	return &historyCursor{postedAt: posted, fundingID: id}, nil
}

func makeHistoryCursor(entry fundingTransaction) string {
	return base64.RawURLEncoding.EncodeToString([]byte(entry.PostedAt.UTC().Format(time.RFC3339Nano) + "|" + entry.FundingID))
}
