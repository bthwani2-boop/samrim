package captainstanding

// Captain interest is a one-way, unauthenticated contact form. It is not a
// standing application and never creates an Identity actor, role or session.
import (
	"context"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

const (
	CaptainInterestPath         = "/v1/captain-interest"
	OperatorCaptainInterestPath = "/v1/operators/captain-interest"
)

type InterestSubmission struct {
	Name              string `json:"name"`
	Phone             string `json:"phone"`
	City              string `json:"city"`
	District          string `json:"district"`
	VehicleType       string `json:"vehicleType"`
	PlateRegistered   *bool  `json:"plateRegistered,omitempty"`
	PhoneType         string `json:"phoneType"`
	Experienced       bool   `json:"experienced"`
	ExperienceDetails string `json:"experienceDetails,omitempty"`
}

// Interest IDs cross JSON number, decimal path and pagination boundaries.

func validInterestID(id int64) bool {
	return jsonwire.ValidVersion(id)
}

type Interest struct {
	ID int64 `json:"id"`
	InterestSubmission
	Contacted bool   `json:"contacted"`
	CreatedAt string `json:"createdAt"`
}
type InterestFilter struct {
	BeforeID    int64
	Limit       int
	City        string
	VehicleType string
	Contacted   *bool
}
type InterestPage struct {
	Items      []Interest `json:"items"`
	NextCursor string     `json:"nextCursor,omitempty"`
}
type InterestRepository interface {
	Insert(context.Context, InterestSubmission) error
	List(context.Context, InterestFilter) (InterestPage, error)
	MarkContacted(context.Context, int64, string) (Interest, error)
}
type InterestService struct {
	identity identityaccess.Sessions
	repo     InterestRepository
}

func NewInterestService(identity identityaccess.Sessions, repo InterestRepository) *InterestService {
	return &InterestService{identity: identity, repo: repo}
}

var phonePattern = regexp.MustCompile(`^7[0-9]{8}$`)
var asciiPhone = regexp.MustCompile(`^(?:\+967|967)?(7[0-9]{8})$`)

func cleanInterestText(value string, min, max int) bool {
	if !utf8.ValidString(value) || strings.TrimSpace(value) != value {
		return false
	}
	chars := []rune(value)
	if len(chars) < min || len(chars) > max {
		return false
	}
	for _, r := range chars {
		if unicode.IsControl(r) || r == '\u200b' || r == '\ufeff' {
			return false
		}
	}
	return true
}
func normalizeInterest(in InterestSubmission) (InterestSubmission, error) {
	matches := asciiPhone.FindStringSubmatch(in.Phone)
	if len(matches) != 2 {
		return InterestSubmission{}, ErrInvalidChange
	}
	in.Phone = matches[1]
	if !phonePattern.MatchString(in.Phone) || !cleanInterestText(in.Name, 4, 100) ||
		!cleanInterestText(in.City, 2, 80) || !cleanInterestText(in.District, 2, 100) ||
		(in.ExperienceDetails != "" && !cleanInterestText(in.ExperienceDetails, 1, 200)) {
		return InterestSubmission{}, ErrInvalidChange
	}
	switch in.VehicleType {
	case "MOTORCYCLE", "ELECTRIC":
		if in.PlateRegistered == nil {
			return InterestSubmission{}, ErrInvalidChange
		}
	case "BICYCLE", "NONE":
		if in.PlateRegistered != nil {
			return InterestSubmission{}, ErrInvalidChange
		}
	default:
		return InterestSubmission{}, ErrInvalidChange
	}
	if in.PhoneType != "SMART" && in.PhoneType != "BASIC" && in.PhoneType != "NONE" {
		return InterestSubmission{}, ErrInvalidChange
	}
	if !in.Experienced && in.ExperienceDetails != "" {
		return InterestSubmission{}, ErrInvalidChange
	}
	return in, nil
}
func (s *InterestService) Submit(ctx context.Context, candidate InterestSubmission) error {
	if s == nil || s.repo == nil {
		return ErrOwnerUnavailable
	}
	normalized, err := normalizeInterest(candidate)
	if err != nil {
		return err
	}
	if err = s.repo.Insert(ctx, normalized); err != nil {
		return err
	}
	return nil
}
func (s *InterestService) authorizeOperator(ctx context.Context, bearer, operation string) (identityaccess.VerifiedActor, error) {
	if s == nil || s.repo == nil {
		return identityaccess.VerifiedActor{}, ErrOwnerUnavailable
	}
	return authorizeActor(ctx, s.identity, bearer, identityaccess.OperatorRole, "", operation)
}

func (filter InterestFilter) valid() bool {
	if filter.Limit < 1 || filter.Limit > 50 || !jsonwire.ValidCounter(filter.BeforeID) ||
		(filter.City != "" && !cleanInterestText(filter.City, 2, 80)) {
		return false
	}
	switch filter.VehicleType {
	case "", "MOTORCYCLE", "ELECTRIC", "BICYCLE", "NONE":
		return true
	default:
		return false
	}
}

func (s *InterestService) List(ctx context.Context, bearer string, filter InterestFilter) (InterestPage, error) {
	return s.list(ctx, bearer, filter, "")
}
func (s *InterestService) list(ctx context.Context, bearer string, filter InterestFilter, operation string) (InterestPage, error) {
	if !filter.valid() {
		return InterestPage{}, ErrInvalidChange
	}
	actor, err := s.authorizeOperator(ctx, bearer, operation)
	if err != nil {
		return InterestPage{}, err
	}
	page, err := s.repo.List(ctx, filter)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, false, operation); authorityErr != nil {
		return InterestPage{}, authorityErr
	}
	if err != nil {
		return InterestPage{}, err
	}
	previous := filter.BeforeID
	for _, row := range page.Items {
		if !validInterestID(row.ID) || (previous != 0 && row.ID >= previous) {
			return InterestPage{}, ErrOwnerUnavailable
		}
		previous = row.ID
	}
	if len(page.Items) > filter.Limit ||
		(page.NextCursor != "" && (len(page.Items) != filter.Limit || page.NextCursor != strconv.FormatInt(previous, 10))) {
		return InterestPage{}, ErrOwnerUnavailable
	}
	return page, nil
}

func (s *InterestService) MarkContacted(ctx context.Context, bearer string, id int64) (Interest, error) {
	return s.markContacted(ctx, bearer, id, "")
}
func (s *InterestService) markContacted(ctx context.Context, bearer string, id int64, operation string) (Interest, error) {
	if !validInterestID(id) {
		return Interest{}, ErrInvalidChange
	}
	actor, err := s.authorizeOperator(ctx, bearer, operation)
	if err != nil {
		return Interest{}, err
	}
	row, err := s.repo.MarkContacted(ctx, id, actor.Subject)
	if authorityErr := confirmAuthority(ctx, s.identity, bearer, actor, true, operation); authorityErr != nil {
		return Interest{}, authorityErr
	}
	if err != nil {
		return Interest{}, err
	}
	if row.ID != id || !row.Contacted {
		return Interest{}, ErrUnknownResult
	}
	return row, nil
}
