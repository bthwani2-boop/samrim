package storecaptain

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

var (
	idPattern    = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)
	storePattern = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)
)

const maxVersion = 9007199254740991

type Membership struct {
	StoreID            string    `json:"storeId"`
	CaptainActorID     string    `json:"captainActorId"`
	Status             string    `json:"status"`
	Version            int64     `json:"version"`
	SourceInvitationID string    `json:"sourceInvitationId"`
	UpdatedAt          time.Time `json:"updatedAt"`
}

type OpenInvitation struct {
	InvitationID     string    `json:"invitationId"`
	StoreID          string    `json:"storeId"`
	InvitedByActorID string    `json:"invitedByActorId"`
	LabelName        string    `json:"labelName"`
	InvitedAt        time.Time `json:"invitedAt"`
	ExpiresAt        time.Time `json:"expiresAt"`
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

type Store struct {
	db     *sql.DB
	schema string
}

func NewStore(db *sql.DB, schema string) (*Store, error) {
	if db == nil || !ownerschema.Valid(schema) {
		return nil, errors.New("invalid storecaptain store configuration")
	}
	return &Store{db: db, schema: schema}, nil
}

func (s *Store) Invite(ctx context.Context, invitationID, storeID, captainActorID, invitedBy, operationID, labelName string, expiresAt time.Time) (string, error) {
	if !idPattern.MatchString(invitationID) || !storePattern.MatchString(storeID) ||
		!validActorID(captainActorID) || !validActorID(invitedBy) ||
		!idPattern.MatchString(operationID) || !validTrimmedText(labelName, 2, 100) || expiresAt.IsZero() {
		return "", errors.New("invalid store captain invite input")
	}
	return ownerschema.TextCommand(ctx, s.db, s.schema, "SELECT invite_store_captain($1,$2,$3,$4,$5,$6,$7)",
		invitationID, storeID, captainActorID, invitedBy, operationID, labelName, expiresAt.UTC())
}

var errInvitationExpired = errors.New("store captain invitation expired")

func (s *Store) AcceptInvitation(ctx context.Context, invitationID, captainActorID, operationID string) (string, error) {
	return s.decideInvitation(ctx, invitationID, captainActorID, operationID, "ACCEPTED")
}

func (s *Store) DeclineInvitation(ctx context.Context, invitationID, captainActorID, operationID string) (string, error) {
	return s.decideInvitation(ctx, invitationID, captainActorID, operationID, "DECLINED")
}

func (s *Store) decideInvitation(ctx context.Context, invitationID, captainActorID, operationID, decision string) (string, error) {
	if !idPattern.MatchString(invitationID) || !validActorID(captainActorID) || !idPattern.MatchString(operationID) {
		return "", errors.New("invalid store captain decision input")
	}
	state, err := ownerschema.TextCommand(ctx, s.db, s.schema, "SELECT decide_store_captain_invitation($1,$2,$3,$4)",
		invitationID, captainActorID, operationID, decision)
	if err != nil {
		return "", err
	}
	// The database's expiry fact has committed before this refusal is exposed.
	// A failed/unknown commit must never be reclassified as a confirmed expiry.
	if state == "EXPIRED" {
		return "", errInvitationExpired
	}
	return state, nil
}

func (s *Store) ChangeMembership(ctx context.Context, storeID, captainActorID string, expectedVersion int64, newStatus, actingActorID, operationID, reason string) (string, error) {
	if !storePattern.MatchString(storeID) || !validActorID(captainActorID) ||
		expectedVersion < 1 || expectedVersion >= maxVersion ||
		(newStatus != "ACTIVE" && newStatus != "SUSPENDED" && newStatus != "REMOVED" && newStatus != "LEFT") ||
		!validActorID(actingActorID) || !idPattern.MatchString(operationID) || !validTrimmedText(reason, 1, 300) {
		return "", errors.New("invalid store captain membership change input")
	}
	return ownerschema.TextCommand(ctx, s.db, s.schema, "SELECT change_store_captain_membership($1,$2,$3,$4,$5,$6,$7)",
		storeID, captainActorID, expectedVersion, newStatus, actingActorID, operationID, reason)
}

func (s *Store) ListOpenInvitationsForCaptain(ctx context.Context, captainActorID string) ([]OpenInvitation, error) {
	if !validActorID(captainActorID) {
		return nil, errors.New("invalid captain actor id")
	}
	tx, err := ownerschema.BeginTransaction(ctx, s.db, s.schema, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT invitation_id, store_id, invited_by_actor_id, label_name, invited_at, expires_at
		FROM open_store_captain_invitations WHERE captain_actor_id=$1 ORDER BY invited_at DESC LIMIT 50`, captainActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []OpenInvitation{}
	for rows.Next() {
		var inv OpenInvitation
		if err := rows.Scan(&inv.InvitationID, &inv.StoreID, &inv.InvitedByActorID, &inv.LabelName, &inv.InvitedAt, &inv.ExpiresAt); err != nil {
			return nil, err
		}
		out = append(out, inv)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Store) ListActiveMembershipsForCaptain(ctx context.Context, captainActorID string) ([]Membership, error) {
	if !validActorID(captainActorID) {
		return nil, errors.New("invalid captain actor id")
	}
	tx, err := ownerschema.BeginTransaction(ctx, s.db, s.schema, &sql.TxOptions{ReadOnly: true, Isolation: sql.LevelReadCommitted})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT store_id, captain_actor_id, 'ACTIVE', version, source_invitation_id, updated_at
		FROM active_store_captain_memberships WHERE captain_actor_id=$1 ORDER BY store_id ASC`, captainActorID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Membership{}
	for rows.Next() {
		var m Membership
		if err := rows.Scan(&m.StoreID, &m.CaptainActorID, &m.Status, &m.Version, &m.SourceInvitationID, &m.UpdatedAt); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}
