package session

import (
	"net/url"
	"regexp"
	"strings"
)

// SessionContext narrows a credential's authority; it never supplies it.
// Native compatibility permits actor/role-only expectations for installed
// clients. A browser expectation always includes the exact durable family.
type SessionContext struct {
	ActorID  string
	Role     string
	FamilyID string
}

var sessionContextEncoding = regexp.MustCompile("^(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})+$")
var sessionFamilyID = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")

func (s *SessionContext) valid() bool {
	return s == nil || (validSessionContext(s.ActorID, s.Role) &&
		(s.FamilyID == "" || sessionFamilyID.MatchString(s.FamilyID)))
}

func (s *SessionContext) exact() bool {
	return s != nil && s.FamilyID != "" && s.valid()
}

func (s *SessionContext) matches(actor, role, family string) bool {
	return s == nil || (s.valid() && s.ActorID == actor && s.Role == role &&
		(s.FamilyID == "" || s.FamilyID == family))
}

// One wire parser for native and browser expectations. Absence is different
// from malformed or incomplete context. Browser callers cannot downgrade an
// explicit family expectation to actor-only scope.
func parseSessionContext(values []string, requireFamily bool) (*SessionContext, bool) {
	if len(values) == 0 {
		return nil, true
	}
	if len(values) != 1 || len(values[0]) > 437 ||
		strings.ContainsFunc(values[0], func(c rune) bool { return c < 33 || c > 126 }) {
		return nil, false
	}
	role, remainder, ok := strings.Cut(values[0], ":")
	encoded, family, hasFamily := strings.Cut(remainder, ":")
	if !ok || (hasFamily && !sessionFamilyID.MatchString(family)) ||
		(requireFamily && !hasFamily) || len(role)+1+len(encoded) > 400 ||
		!sessionContextEncoding.MatchString(encoded) {
		return nil, false
	}
	actor, err := url.PathUnescape(encoded)
	if err != nil {
		return nil, false
	}
	expectation := &SessionContext{ActorID: actor, Role: role, FamilyID: family}
	if !expectation.valid() {
		return nil, false
	}
	return expectation, true
}
