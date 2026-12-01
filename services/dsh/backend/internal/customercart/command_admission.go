package customercart

import (
	jsonv2 "encoding/json/v2"
	"net/http"
	"strings"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

// decodeCustomerCommand is the single Customer owner body admission boundary.
// Native apps use verified bearer transport; Web commands go through the
// same-origin Customer BFF, never directly through a browser cross-origin POST.
// Native JSON v2 rejects duplicate (including escaped) names, malformed
// Unicode, unknown fields, case variants and trailing JSON values. Required
// member presence and domain limits remain explicit in each typed command.
func decodeCustomerCommand(w http.ResponseWriter, r *http.Request, limit int64, dst any) bool {
	site := r.Header.Values("Sec-Fetch-Site")
	if len(r.Header.Values("Origin")) != 0 || len(site) > 1 ||
		(len(site) == 1 && strings.EqualFold(site[0], "cross-site")) {
		return false
	}
	body, ok := jsonwire.ReadCommand(w, r, limit)
	return ok && jsonv2.Unmarshal(body, dst, jsonv2.RejectUnknownMembers(true)) == nil
}
