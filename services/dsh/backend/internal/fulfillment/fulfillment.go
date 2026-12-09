package fulfillment

import (
	"context"
	"database/sql"
	"errors"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"regexp"
	"unicode"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

var (
	digestPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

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
	if db == nil || !ownerschema.Valid(schema) {
		return nil, errors.New("invalid fulfillment store configuration")
	}
	return &Store{db: db, schema: schema}, nil
}

func (s *Store) ConfirmStoreHandoff(ctx context.Context, assignmentID, orderID, storeID, actorID, operationID string, itemCount int) (string, error) {
	if !publicid.ValidFulfillmentReference(assignmentID) || !publicid.ValidFulfillmentOrder(orderID) || !publicid.Valid(storeID) ||
		!identityaccess.ValidActorID(actorID) || !publicid.ValidOperation(operationID) || itemCount < 1 || itemCount > 10000 {
		return "", errors.New("invalid store handoff input")
	}
	return ownerschema.TextCommand(ctx, s.db, s.schema, "SELECT confirm_store_handoff($1,$2,$3,$4,$5,$6)",
		assignmentID, orderID, storeID, actorID, operationID, itemCount)
}

func (s *Store) CompleteCaptainPickup(ctx context.Context, assignmentID, captainActorID, operationID, proofDigest string) (string, error) {
	if !publicid.ValidFulfillmentReference(assignmentID) || !identityaccess.ValidActorID(captainActorID) ||
		!publicid.ValidOperation(operationID) || !digestPattern.MatchString(proofDigest) {
		return "", errors.New("invalid captain pickup input")
	}
	return ownerschema.TextCommand(ctx, s.db, s.schema, "SELECT complete_captain_pickup($1,$2,$3,$4)",
		assignmentID, captainActorID, operationID, proofDigest)
}

func (s *Store) RecordDeliveryOutcome(ctx context.Context, assignmentID, captainActorID, outcome, operationID, proofDigest, notes string) (string, error) {
	if !publicid.ValidFulfillmentReference(assignmentID) || !identityaccess.ValidActorID(captainActorID) ||
		(outcome != "DELIVERED" && outcome != "FAILED_RETURNED_TO_STORE") ||
		!publicid.ValidOperation(operationID) || !digestPattern.MatchString(proofDigest) || !validNotes(notes) {
		return "", errors.New("invalid delivery outcome input")
	}
	return ownerschema.TextCommand(ctx, s.db, s.schema, "SELECT record_delivery_outcome($1,$2,$3,$4,$5,$6)",
		assignmentID, captainActorID, outcome, operationID, proofDigest, notes)
}

func (s *Store) CompleteCustomerPickup(ctx context.Context, orderID, storeID, customerActorID, releasedByActorID, operationID, proofDigest string) (string, error) {
	if !publicid.ValidFulfillmentOrder(orderID) || !publicid.Valid(storeID) ||
		!identityaccess.ValidActorID(customerActorID) || !identityaccess.ValidActorID(releasedByActorID) ||
		!publicid.ValidOperation(operationID) || !digestPattern.MatchString(proofDigest) {
		return "", errors.New("invalid customer pickup input")
	}
	return ownerschema.TextCommand(ctx, s.db, s.schema, "SELECT complete_customer_pickup($1,$2,$3,$4,$5,$6)",
		orderID, storeID, customerActorID, releasedByActorID, operationID, proofDigest)
}
