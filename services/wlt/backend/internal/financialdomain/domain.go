package financialdomain

import (
	"regexp"
	"strconv"
	"time"
)

// Shared scalar syntax from the WLT financial contracts. Syntax alone grants
// no identity, role, resource ownership or operation authority.
var (
	idPattern                = regexp.MustCompile("^[A-Za-z0-9._-]{8,128}$")
	storeIDRule              = regexp.MustCompile("^[a-z0-9-]{1,64}$")
	decimalYER               = regexp.MustCompile("^(0|[1-9][0-9]{0,37})$")
	agreementProposalInstant = regexp.MustCompile("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,6}0*)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$")
)

const MaxVersion = 9007199254740991

func ValidID(raw string) bool {
	return idPattern.MatchString(raw)
}

func ValidStoreID(raw string) bool {
	return storeIDRule.MatchString(raw)
}

func ValidDecimalYER(raw string) bool {
	return decimalYER.MatchString(raw)
}

func ParseInt64YER(raw string) (int64, bool) {
	if !decimalYER.MatchString(raw) {
		return 0, false
	}
	amount, err := strconv.ParseInt(raw, 10, 64)
	return amount, err == nil
}

// Financial instants must be exact PostgreSQL microseconds and nonzero
// UTC RFC 3339 dates. Rounding changes replay and keyset identity.
func ValidInstant(at time.Time) bool {
	at = at.UTC()
	return !at.IsZero() && at.Year() >= 1 && at.Year() <= 9999 && at.Nanosecond()%1000 == 0
}

// Commands may carry an offset and redundant trailing fractional zeros;
// the stored instant must remain exactly representable.
func ParseAgreementInstant(raw string) (time.Time, bool) {
	if !agreementProposalInstant.MatchString(raw) {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339, raw)
	if err != nil || !ValidInstant(at) {
		return time.Time{}, false
	}
	return at.UTC(), true
}
