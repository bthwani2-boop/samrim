// Package publicid admits DSH-owned public resource identifiers, not resource authority.
package publicid

import "regexp"

// PublicId is the owner OpenAPI ASCII grammar. All DSH resource consumers
// admit the same primitive syntax before their own domain/authorization rules.
var syntax = regexp.MustCompile("^[a-z0-9-]{1,64}$")

func Valid(value string) bool {
	return syntax.MatchString(value)
}

// ValidOperation admits the owner command identity grammar, not permission to execute.
var operationSyntax = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)

func ValidOperation(value string) bool { return operationSyntax.MatchString(value) }
