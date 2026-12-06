package jsonwire

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

var versionPositiveDecimal = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

// Version-history endpoints accept at most two actual selectors.
// net/url intentionally ignores empty query segments; reject them before
// decoding, while preserving normal percent-encoded values and key ordering.
func VersionHistoryParams(raw string) (limit int, before int64, ok bool) {
	if raw == "" {
		return 20, 0, true
	}
	first, rest, separated := strings.Cut(raw, "&")
	if first == "" || (separated && (rest == "" || strings.Contains(rest, "&"))) {
		return 0, 0, false
	}
	values, err := url.ParseQuery(raw)
	if err != nil {
		return 0, 0, false
	}
	limit = 20
	for key, entries := range values {
		if len(entries) != 1 || (key != "limit" && key != "beforeVersion") {
			return 0, 0, false
		}
		if !versionPositiveDecimal.MatchString(entries[0]) {
			return 0, 0, false
		}
		number, err := strconv.ParseInt(entries[0], 10, 64)
		if err != nil {
			return 0, 0, false
		}
		switch key {
		case "limit":
			if number > 50 {
				return 0, 0, false
			}
			limit = int(number)
		case "beforeVersion":
			before = number
		}
	}
	return limit, before, true
}
