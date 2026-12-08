package dispatch

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode"
)

var (
	idPattern     = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)
	orderPattern  = regexp.MustCompile(`^order-[A-Za-z0-9._-]{1,122}$`)
	schemaPattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,62}$`)
)

type OpenOffer struct {
	OfferID            string    `json:"offerId"`
	OrderID            string    `json:"orderId"`
	CaptainActorID     string    `json:"captainActorId"`
	CoarseDeliveryArea string    `json:"coarseDeliveryArea"`
	OfferedAt          time.Time `json:"offeredAt"`
	ExpiresAt          time.Time `json:"expiresAt"`
}

type ActiveAssignment struct {
	AssignmentID      string    `json:"assignmentId"`
	OrderID           string    `json:"orderId"`
	OfferID           *string   `json:"offerId"`
	CaptainActorID    string    `json:"captainActorId"`
	AssignedByActorID string    `json:"assignedByActorId"`
	AssignedAt        time.Time `json:"assignedAt"`
}

func validActorID(raw string) bool {
	if len(raw) == 0 || len(raw) > 128 {
		return false
	}
	runes := []rune(raw)
	if unicode.IsSpace(runes[0]) || unicode.IsSpace(runes[len(runes)-1]) {
		return false
	}
	for _, r := range runes {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func validTrimmedText(raw string, minLen, maxLen int) bool {
	if raw != strings.TrimSpace(raw) {
		return false
	}
	n := len([]rune(raw))
	if n < minLen || n > maxLen {
		return false
	}
	for _, r := range raw {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

func ValidOfferInput(offerID, orderID, captainActorID, batchOpID, coarseArea string, expiresAt time.Time) bool {
	return idPattern.MatchString(offerID) &&
		orderPattern.MatchString(orderID) &&
		validActorID(captainActorID) &&
		idPattern.MatchString(batchOpID) &&
		validTrimmedText(coarseArea, 2, 120) &&
		!expiresAt.IsZero()
}

func ValidAcceptInput(offerID, captainActorID, assignmentID, operationID string) bool {
	return idPattern.MatchString(offerID) &&
		validActorID(captainActorID) &&
		idPattern.MatchString(assignmentID) &&
		idPattern.MatchString(operationID)
}

func ValidDeclineInput(offerID, captainActorID, operationID string) bool {
	return idPattern.MatchString(offerID) &&
		validActorID(captainActorID) &&
		idPattern.MatchString(operationID)
}

func ValidReleaseInput(assignmentID, actorID, operationID, reason string) bool {
	return idPattern.MatchString(assignmentID) &&
		validActorID(actorID) &&
		idPattern.MatchString(operationID) &&
		validTrimmedText(reason, 1, 300)
}

type Store struct {
	db     *sql.DB
	schema string
}

func NewStore(db *sql.DB, schema string) (*Store, error) {
	if db == nil || !schemaPattern.MatchString(schema) {
		return nil, errors.New("invalid dispatch store configuration")
	}
	return &Store{db: db, schema: schema}, nil
}

func (s *Store) IssueOffer(ctx context.Context, offerID, orderID, captainActorID, batchOpID, coarseArea string, expiresAt time.Time) (string, error) {
	if !ValidOfferInput(offerID, orderID, captainActorID, batchOpID, coarseArea, expiresAt) {
		return "", errors.New("invalid dispatch offer input")
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var outcome string
	q := fmt.Sprintf("SELECT %s.issue_dispatch_offer($1,$2,$3,$4,$5,$6)", s.schema)
	if err := tx.QueryRowContext(ctx, q, offerID, orderID, captainActorID, batchOpID, coarseArea, expiresAt.UTC()).Scan(&outcome); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return outcome, nil
}

func (s *Store) AcceptOffer(ctx context.Context, offerID, captainActorID, assignmentID, operationID string) (string, error) {
	if !ValidAcceptInput(offerID, captainActorID, assignmentID, operationID) {
		return "", errors.New("invalid dispatch accept input")
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var outcome string
	q := fmt.Sprintf("SELECT %s.accept_dispatch_offer($1,$2,$3,$4)", s.schema)
	if err := tx.QueryRowContext(ctx, q, offerID, captainActorID, assignmentID, operationID).Scan(&outcome); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return outcome, nil
}

func (s *Store) DeclineOffer(ctx context.Context, offerID, captainActorID, operationID string) (string, error) {
	if !ValidDeclineInput(offerID, captainActorID, operationID) {
		return "", errors.New("invalid dispatch decline input")
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var outcome string
	q := fmt.Sprintf("SELECT %s.decline_dispatch_offer($1,$2,$3)", s.schema)
	if err := tx.QueryRowContext(ctx, q, offerID, captainActorID, operationID).Scan(&outcome); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return outcome, nil
}

func (s *Store) ReleaseAssignment(ctx context.Context, assignmentID, actorID, operationID, reason string) (string, error) {
	if !ValidReleaseInput(assignmentID, actorID, operationID, reason) {
		return "", errors.New("invalid assignment release input")
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var outcome string
	q := fmt.Sprintf("SELECT %s.release_delivery_assignment($1,$2,$3,$4)", s.schema)
	if err := tx.QueryRowContext(ctx, q, assignmentID, actorID, operationID, reason).Scan(&outcome); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return outcome, nil
}

func (s *Store) ListOpenOffersForCaptain(ctx context.Context, captainActorID string) ([]OpenOffer, error) {
	if !validActorID(captainActorID) {
		return nil, errors.New("invalid captain actor id")
	}
	q := fmt.Sprintf(`SELECT offer_id, order_id, captain_actor_id, coarse_delivery_area, offered_at, expires_at
		FROM %s.open_dispatch_offers WHERE captain_actor_id=$1 ORDER BY expires_at ASC, offer_id ASC`, s.schema)
	rows, err := s.db.QueryContext(ctx, q, captainActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []OpenOffer{}
	for rows.Next() {
		var o OpenOffer
		if err := rows.Scan(&o.OfferID, &o.OrderID, &o.CaptainActorID, &o.CoarseDeliveryArea, &o.OfferedAt, &o.ExpiresAt); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

func (s *Store) ReadActiveAssignmentForOrder(ctx context.Context, orderID string) (*ActiveAssignment, error) {
	if !orderPattern.MatchString(orderID) {
		return nil, errors.New("invalid order id")
	}
	q := fmt.Sprintf(`SELECT assignment_id, order_id, offer_id, captain_actor_id, assigned_by_actor_id, assigned_at
		FROM %s.active_delivery_assignments WHERE order_id=$1`, s.schema)
	var a ActiveAssignment
	err := s.db.QueryRowContext(ctx, q, orderID).Scan(
		&a.AssignmentID, &a.OrderID, &a.OfferID, &a.CaptainActorID, &a.AssignedByActorID, &a.AssignedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}

func (s *Store) ReadActiveAssignmentForCaptain(ctx context.Context, captainActorID string) (*ActiveAssignment, error) {
	if !validActorID(captainActorID) {
		return nil, errors.New("invalid captain actor id")
	}
	q := fmt.Sprintf(`SELECT assignment_id, order_id, offer_id, captain_actor_id, assigned_by_actor_id, assigned_at
		FROM %s.active_delivery_assignments WHERE captain_actor_id=$1`, s.schema)
	var a ActiveAssignment
	err := s.db.QueryRowContext(ctx, q, captainActorID).Scan(
		&a.AssignmentID, &a.OrderID, &a.OfferID, &a.CaptainActorID, &a.AssignedByActorID, &a.AssignedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &a, nil
}
