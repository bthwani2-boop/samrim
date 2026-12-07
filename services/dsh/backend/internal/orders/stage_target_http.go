package orders

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
)

type stageTargetApproval struct {
	OperationID     string `json:"operationId"`
	ExpectedVersion *int64 `json:"expectedVersion"`
	TargetMinutes   *int   `json:"targetMinutes"`
	WarningMinutes  *int   `json:"warningMinutes"`
	Reason          string `json:"reason"`
}

func NewStageTargetApprovalHandler(db *sql.DB, schema string, identity sessionResolver) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
			orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
			return
		}
		if r.Method != http.MethodPatch {
			w.Header().Set("Allow", http.MethodPatch)
			orderReadFailure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		mode, stage := FulfillmentMode(r.PathValue("mode")), Stage(r.PathValue("stage"))
		var input stageTargetApproval
		if r.URL.RawPath != "" || r.URL.ForceQuery || r.URL.RawQuery != "" || !validTargetScope(mode, stage) ||
			jsonwire.DecodeObject(w, r, 4096, &input) != nil || input.ExpectedVersion == nil ||
			input.TargetMinutes == nil || input.WarningMinutes == nil {
			orderReadFailure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		credential, ok := orderCredential(r, stageTargetWrite)
		if !ok {
			orderReadFailure(w, http.StatusUnauthorized, "UNAUTHORIZED")
			return
		}
		if db == nil || identity == nil || !ownerschema.Isolated(schema) {
			orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		defer cancel()
		actor, ok := verifyOrderViewer(ctx, w, identity, credential, stageTargetWrite)
		if !ok {
			return
		}
		change := StageTargetChange{
			Mode: mode, Stage: stage, OperationID: input.OperationID, ExpectedVersion: *input.ExpectedVersion,
			TargetMinutes: *input.TargetMinutes, WarningMinutes: *input.WarningMinutes, Reason: input.Reason,
		}
		if !validStageTargetChange(change, actor) {
			orderReadFailure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
		if err != nil {
			orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		defer tx.Rollback()
		receipt, err := RecordStageTarget(ctx, tx, schema, actor, change)
		current, ok := verifyOrderViewer(ctx, w, identity, credential, stageTargetWrite)
		if !ok {
			return
		}
		if current != actor {
			orderReadFailure(w, http.StatusForbidden, "FORBIDDEN")
			return
		}
		if err != nil {
			switch {
			case errors.Is(err, ErrVersion):
				orderReadFailure(w, http.StatusConflict, "VERSION_CONFLICT")
			case errors.Is(err, ErrOperationConflict):
				orderReadFailure(w, http.StatusConflict, "OPERATION_ID_REUSED")
			default:
				orderReadFailure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			}
			return
		}
		if err = tx.Commit(); err != nil {
			orderReadFailure(w, http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, receipt)
	})
}
