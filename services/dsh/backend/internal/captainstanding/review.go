package captainstanding

import (
	"context"
	"encoding/base64"
	"errors"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

type StandingPage struct {
	Items      []Standing `json:"items"`
	NextCursor string     `json:"nextCursor,omitempty"`
}

func reviewStatus(status Status) bool {
	return status == Pending || status == Approved || status == Suspended || status == Revoked
}
func reviewActorID(actorID string) bool {
	return identityaccess.ValidActorID(actorID) &&
		!strings.ContainsAny(actorID, "/\\") && actorID != "." && actorID != ".."
}
func reviewAfter(status Status, cursor string) (string, error) {
	if cursor == "" {
		return "", nil
	}
	if len(cursor) > 512 {
		return "", ErrInvalidChange
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(cursor)
	if err != nil || !utf8.Valid(decoded) || base64.RawURLEncoding.EncodeToString(decoded) != cursor {
		return "", ErrInvalidChange
	}
	parts := strings.SplitN(string(decoded), "\n", 2)
	if len(parts) != 2 || parts[0] != string(status) || !reviewActorID(parts[1]) {
		return "", ErrInvalidChange
	}
	return parts[1], nil
}
func parseReviewQuery(raw string) (Status, int, string, error) {
	if len(raw) > 2048 {
		return "", 0, "", ErrInvalidChange
	}
	values, err := url.ParseQuery(raw)
	if err != nil {
		return "", 0, "", ErrInvalidChange
	}
	for key, value := range values {
		if (key != "status" && key != "limit" && key != "cursor") || len(value) != 1 || !utf8.ValidString(value[0]) || value[0] == "" {
			return "", 0, "", ErrInvalidChange
		}
	}
	status, limit := Pending, 20
	if values.Has("status") {
		status = Status(values.Get("status"))
	}
	if !reviewStatus(status) {
		return "", 0, "", ErrInvalidChange
	}
	if values.Has("limit") {
		parsed, valid := jsonwire.ParseCanonicalNonnegativeInt64(values.Get("limit"))
		if !valid || parsed < 1 || parsed > 50 {
			return "", 0, "", ErrInvalidChange
		}
		limit = int(parsed)
	}
	cursor := values.Get("cursor")
	if _, err = reviewAfter(status, cursor); err != nil {
		return "", 0, "", err
	}
	return status, limit, cursor, nil
}
func (s *Service) ListForOperator(ctx context.Context, bearer string, status Status, limit int, cursor string) (StandingPage, error) {
	return s.listForOperator(ctx, bearer, status, limit, cursor, "")
}

func (s *Service) listForOperator(ctx context.Context, bearer string, status Status, limit int, cursor, operation string) (StandingPage, error) {
	if s == nil || s.repo == nil {
		return StandingPage{}, ErrOwnerUnavailable
	}
	if !reviewStatus(status) || limit < 1 || limit > 50 {
		return StandingPage{}, ErrInvalidChange
	}
	after, err := reviewAfter(status, cursor)
	if err != nil {
		return StandingPage{}, err
	}
	actor, err := authorizeActor(ctx, s.identity, bearer, identityaccess.OperatorRole, "", operation)
	if err != nil {
		return StandingPage{}, err
	}
	items, err := s.repo.List(ctx, status, after, limit+1)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, false, operation); authorityErr != nil {
		return StandingPage{}, authorityErr
	}
	if err != nil || len(items) > limit+1 {
		return StandingPage{}, ErrOwnerUnavailable
	}
	previous := after
	for _, item := range items {
		if !reviewActorID(item.ActorID) || item.Status != status || !validStandingVersion(item.Status, item.Version) || item.ActorID <= previous {
			return StandingPage{}, ErrOwnerUnavailable
		}
		previous = item.ActorID
	}
	page := StandingPage{Items: items}
	if page.Items == nil {
		page.Items = []Standing{}
	}
	if len(items) > limit {
		page.Items = items[:limit]
		page.NextCursor = base64.RawURLEncoding.EncodeToString([]byte(string(status) + "\n" + page.Items[limit-1].ActorID))
	}
	return page, nil
}

func (s *Service) ReadForOperator(ctx context.Context, bearer, actorID string) (Standing, error) {
	return s.readForOperator(ctx, bearer, actorID, "")
}

func (s *Service) readForOperator(ctx context.Context, bearer, actorID, operation string) (Standing, error) {
	if s == nil || s.repo == nil {
		return Standing{}, ErrOwnerUnavailable
	}
	if !reviewActorID(actorID) {
		return Standing{}, ErrInvalidChange
	}
	actor, err := authorizeActor(ctx, s.identity, bearer, identityaccess.OperatorRole, "", operation)
	if err != nil {
		return Standing{}, err
	}
	standing, err := s.repo.Read(ctx, actorID)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, false, operation); authorityErr != nil {
		return Standing{}, authorityErr
	}
	if errors.Is(err, ErrNotEligible) {
		return Standing{}, ErrNotFound
	}
	if err != nil || standing.ActorID != actorID || !reviewStatus(standing.Status) || !validStandingVersion(standing.Status, standing.Version) {
		return Standing{}, ErrOwnerUnavailable
	}
	return standing, nil
}
