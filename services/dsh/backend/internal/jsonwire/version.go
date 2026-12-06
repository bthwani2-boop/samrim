package jsonwire

// MaxVersion is the exact interoperable positive JSON integer ceiling.
const MaxVersion int64 = 9007199254740991

func ValidVersion(version int64) bool { return version >= 1 && version <= MaxVersion }
