// Package ownerschema defines the exact DSH PostgreSQL namespace domain.
// It validates names only; database, role and operation admission remain at
// their existing owners. SQL callers must still quote identifiers and bind values.
package ownerschema

import "regexp"

// PostgreSQL 18's default identifier limit is 63 bytes. The nine-byte
// dsh_test_ prefix leaves 54 ASCII bytes; never allow silent truncation.
var isolated = regexp.MustCompile(`^dsh_test_[a-z0-9_]{1,54}$`)

// Isolated admits only a bounded disposable/development DSH namespace.
func Isolated(name string) bool {
	return isolated.MatchString(name)
}

// Valid also admits the canonical DSH namespace where the caller's own
// database, role and operation policy permits it.
func Valid(name string) bool {
	return name == "dsh" || Isolated(name)
}

// Orderability fixtures exercise the same native checkout owner boundary.
// This pair has no serving or retained-database authority.
const (
	OrderabilityDatabase  = "bthwani_dsh_orderability_test"
	OrderabilityOwnerRole = "bthwani_dsh_orderability_owner"
)
