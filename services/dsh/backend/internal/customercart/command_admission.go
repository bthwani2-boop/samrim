package customercart

import (
	jsonv2 "encoding/json/v2"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

// decodeCustomerCommand is the single Customer owner body admission boundary.
// Native and admitted direct browser requests use the same verified bearer
// and domain command contracts. Unadmitted browser requests fail closed.
// Native JSON v2 rejects duplicate (including escaped) names, malformed
// Unicode, unknown fields, case variants and trailing JSON values. Required
// member presence and domain limits remain explicit in each typed command.
func decodeCustomerCommand(w http.ResponseWriter, r *http.Request, limit int64, dst any) bool {
	if !browseraccess.NativeOrAdmitted(r) {
		return false
	}
	body, ok := jsonwire.ReadCommand(w, r, limit)
	return ok && jsonv2.Unmarshal(body, dst, jsonv2.RejectUnknownMembers(true)) == nil
}
