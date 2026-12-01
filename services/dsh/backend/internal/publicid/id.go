// Package publicid admits DSH-owned public resource identifiers, not resource authority.
package publicid

import "regexp"

// PublicId is the owner OpenAPI ASCII grammar. All DSH resource consumers
// admit the same primitive syntax before their own domain/authorization rules.
var syntax = regexp.MustCompile("^[a-z0-9-]{1,64}$")

func Valid(value string) bool {
	return syntax.MatchString(value)
}
