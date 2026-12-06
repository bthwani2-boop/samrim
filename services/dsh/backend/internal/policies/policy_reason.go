package policies

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// policyReason admits the raw audit text before any persistence or hash.
// PostgreSQL text cannot represent NUL. Keep the existing stricter
// control-character profiles for fulfillment and registration; do not
// invalidate retained multiline operational/delivery reasons.
func policyReason(raw string, controlsForbidden bool) (string, bool) {
	if !utf8.ValidString(raw) || strings.ContainsRune(raw, 0) || utf8.RuneCountInString(raw) > 300 {
		return "", false
	}
	reason := strings.TrimSpace(raw)
	if reason == "" || (controlsForbidden && strings.ContainsFunc(reason, unicode.IsControl)) {
		return "", false
	}
	return reason, true
}

func canonicalPolicyReason(reason string, controlsForbidden bool) bool {
	normalized, valid := policyReason(reason, controlsForbidden)
	return valid && normalized == reason
}
