package jsonwire

// MaxExactInteger is the interoperable JSON integer ceiling (RFC 8259 §6).
// Domain limits and transition reserves are owned by their respective consumers.
const MaxExactInteger int64 = 1<<53 - 1

func ValidCounter(value int64) bool         { return value >= 0 && value <= MaxExactInteger }
func ValidVersion(value int64) bool         { return value >= 1 && value <= MaxExactInteger }
func ValidExpectedCounter(value int64) bool { return value >= 0 && value < MaxExactInteger }
func ValidExpectedVersion(value int64) bool { return value >= 1 && value < MaxExactInteger }
