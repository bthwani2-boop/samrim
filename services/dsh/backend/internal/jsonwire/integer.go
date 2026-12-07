package jsonwire

import "strconv"

// MaxExactInteger is the interoperable JSON integer ceiling (RFC 8259 §6).
// Domain limits and transition reserves are owned by their respective consumers.
const MaxExactInteger int64 = 1<<53 - 1

func ValidCounter(value int64) bool         { return value >= 0 && value <= MaxExactInteger }
func ValidVersion(value int64) bool         { return value >= 1 && value <= MaxExactInteger }
func ValidExpectedCounter(value int64) bool { return value >= 0 && value < MaxExactInteger }
func ValidExpectedVersion(value int64) bool { return value >= 1 && value < MaxExactInteger }

// ParseCanonicalNonnegativeInt64 admits one ASCII decimal spelling without
// signs, leading zeroes, coercion or overflow. The consuming contract retains
// its own range: exact JSON counters, positive quantities and decimal money
// strings intentionally have different limits.
func ParseCanonicalNonnegativeInt64(raw string) (int64, bool) {
	if len(raw) == 0 || len(raw) > 19 {
		return 0, false
	}
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value < 0 || strconv.FormatInt(value, 10) != raw {
		return 0, false
	}
	return value, true
}
