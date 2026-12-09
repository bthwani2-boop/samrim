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
var opaqueSyntax = regexp.MustCompile(`^[A-Za-z0-9._-]{8,128}$`)

func ValidOperation(value string) bool { return opaqueSyntax.MatchString(value) }

// ValidFulfillmentReference admits the opaque dispatch, assignment and
// membership reference syntax; it does not establish ownership or authority.
func ValidFulfillmentReference(value string) bool { return opaqueSyntax.MatchString(value) }

// The fulfillment contracts admit a broader Order reference than the
// checkout-generated Order identifier. Preserve both contracts.
var fulfillmentOrderSyntax = regexp.MustCompile(`^order-[A-Za-z0-9._-]{1,122}$`)

func ValidFulfillmentOrder(value string) bool { return fulfillmentOrderSyntax.MatchString(value) }
