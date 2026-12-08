package fulfillment

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"unicode"
)

var (
	idPattern     = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)
	orderPattern  = regexp.MustCompile(`^order-[A-Za-z0-9._-]{1,122}$`)
	storePattern  = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)
	digestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
	schemaPattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,62}$`)
)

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

func validNotes(raw string) bool {
	if len([]rune(raw)) > 300 {
		return false
	}
	for _, r := range raw {
		if unicode.IsControl(r) {
			return false
		}
	}
	return true
}

type Store struct {
	db     *sql.DB
	schema string
}

func NewStore(db *sql.DB, schema string) (*Store, error) {
	if db == nil || !schemaPattern.MatchString(schema) {
		return nil, errors.New("invalid fulfillment store configuration")
	}
	return &Store{db: db, schema: schema}, nil
}

func (s *Store) ConfirmStoreHandoff(ctx context.Context, assignmentID, orderID, storeID, actorID, operationID string, itemCount int) (string, error) {
	if !idPattern.MatchString(assignmentID) || !orderPattern.MatchString(orderID) || !storePattern.MatchString(storeID) ||
		!validActorID(actorID) || !idPattern.MatchString(operationID) || itemCount < 1 || itemCount > 10000 {
		return "", errors.New("invalid store handoff input")
	}
	return s.execCommand(ctx, fmt.Sprintf("SELECT %s.confirm_store_handoff($1,$2,$3,$4,$5,$6)", s.schema),
		assignmentID, orderID, storeID, actorID, operationID, itemCount)
}

func (s *Store) CompleteCaptainPickup(ctx context.Context, assignmentID, captainActorID, operationID, proofDigest string) (string, error) {
	if !idPattern.MatchString(assignmentID) || !validActorID(captainActorID) ||
		!idPattern.MatchString(operationID) || !digestPattern.MatchString(proofDigest) {
		return "", errors.New("invalid captain pickup input")
	}
	return s.execCommand(ctx, fmt.Sprintf("SELECT %s.complete_captain_pickup($1,$2,$3,$4)", s.schema),
		assignmentID, captainActorID, operationID, proofDigest)
}

func (s *Store) RecordDeliveryOutcome(ctx context.Context, assignmentID, captainActorID, outcome, operationID, proofDigest, notes string) (string, error) {
	if !idPattern.MatchString(assignmentID) || !validActorID(captainActorID) ||
		(outcome != "DELIVERED" && outcome != "FAILED_RETURNED_TO_STORE") ||
		!idPattern.MatchString(operationID) || !digestPattern.MatchString(proofDigest) || !validNotes(notes) {
		return "", errors.New("invalid delivery outcome input")
	}
	return s.execCommand(ctx, fmt.Sprintf("SELECT %s.record_delivery_outcome($1,$2,$3,$4,$5,$6)", s.schema),
		assignmentID, captainActorID, outcome, operationID, proofDigest, notes)
}

func (s *Store) CompleteCustomerPickup(ctx context.Context, orderID, storeID, customerActorID, releasedByActorID, operationID, proofDigest string) (string, error) {
	if !orderPattern.MatchString(orderID) || !storePattern.MatchString(storeID) ||
		!validActorID(customerActorID) || !validActorID(releasedByActorID) ||
		!idPattern.MatchString(operationID) || !digestPattern.MatchString(proofDigest) {
		return "", errors.New("invalid customer pickup input")
	}
	return s.execCommand(ctx, fmt.Sprintf("SELECT %s.complete_customer_pickup($1,$2,$3,$4,$5,$6)", s.schema),
		orderID, storeID, customerActorID, releasedByActorID, operationID, proofDigest)
}

func (s *Store) execCommand(ctx context.Context, query string, args ...any) (string, error) {
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	var result string
	if err := tx.QueryRowContext(ctx, query, args...).Scan(&result); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return result, nil
}
