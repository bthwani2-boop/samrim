package jsonwire

import (
	"net/url"
	"strings"
)

// Version-history endpoints accept at most two actual selectors.
// net/url intentionally ignores empty query segments; reject them before
// decoding, while preserving normal percent-encoded values and key ordering.
func VersionHistoryParams(raw string) (limit int, before int64, ok bool) {
	if raw == "" {
		return 20, 0, true
	}
	if !validQuerySegments(raw) || strings.Count(raw, "&") > 1 {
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
		number, valid := ParseCanonicalNonnegativeInt64(entries[0])
		if !valid || number == 0 {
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
