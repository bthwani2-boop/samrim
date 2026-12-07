package wallet

import (
	"context"
	"encoding/json/v2"
	"net/http"
	"time"
)

func failure(w http.ResponseWriter, status int, code string) {
	reply(w, status, map[string]string{"error": code}, "OWNER_UNAVAILABLE", nil, time.Time{})
}

func identityFailure(w http.ResponseWriter, status int) {
	switch status {
	case http.StatusUnauthorized:
		failure(w, status, "UNAUTHORIZED")
	case http.StatusForbidden:
		failure(w, status, "FORBIDDEN")
	default:
		failure(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	}
}

// Encode the complete strict owner document before committing a status.
// The caller owns its unavailable/unknown outcome: a failed command receipt
// never proves that the underlying financial effect was rejected or rolled back.
// Bound every private success or conflict to the earliest admitted owner and
// request deadline, including response encoding. No public error can extend it.
func financialDisclosureDeadline(ctx context.Context, expires time.Time) time.Time {
	if deadline, ok := ctx.Deadline(); ok && deadline.Before(expires) {
		return deadline
	}
	return expires
}

func financialDisclosureCurrent(ctx context.Context, expires time.Time) bool {
	return ctx != nil && !expires.IsZero() && ctx.Err() == nil && time.Now().Before(financialDisclosureDeadline(ctx, expires))
}

func reply(w http.ResponseWriter, status int, body any, unavailableCode string, ctx context.Context, expires time.Time) {
	encoded, err := json.Marshal(body)
	if err != nil || ((status == http.StatusOK || status == http.StatusConflict) && !financialDisclosureCurrent(ctx, expires)) {
		status = http.StatusServiceUnavailable
		// Every caller supplies a fixed owner-defined ASCII error code.
		encoded = []byte(`{"error":"` + unavailableCode + `"}`)
	}
	headers := w.Header()
	headers.Set("Cache-Control", "no-store")
	headers.Set("Content-Type", "application/json")
	headers.Set("X-Content-Type-Options", "nosniff")
	headers.Del("WWW-Authenticate")
	if status == http.StatusUnauthorized {
		headers.Set("WWW-Authenticate", `Bearer realm="wlt"`)
	}
	w.WriteHeader(status)
	_, _ = w.Write(append(encoded, '\n'))
}
