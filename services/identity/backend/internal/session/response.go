package session

import (
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"net/http"
)

// respond admits the complete JSON document before publishing the receipt.
// Preserve the established wire representation while rejecting malformed
// Unicode and ambiguous object names rather than replacing owner data.
// An unavailable receipt does not imply rollback of a durable effect.
func respond(w http.ResponseWriter, status int, value any) {
	data, err := jsonv2.Marshal(value,
		json.DefaultOptionsV1(),
		jsontext.AllowInvalidUTF8(false),
		jsontext.AllowDuplicateNames(false),
	)
	headers := w.Header()
	if err != nil {
		status = http.StatusServiceUnavailable
		data = []byte(`{"error":"OWNER_UNAVAILABLE"}`)
		headers.Del("WWW-Authenticate")
	}
	// Existing owner cookie transitions and CORS headers are independent
	// of receipt encoding and must survive an unavailable receipt.
	noStore(w)
	headers.Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(data, '\n'))
}

func noStore(w http.ResponseWriter) {
	headers := w.Header()
	headers.Set("Cache-Control", "no-store")
	headers.Set("X-Content-Type-Options", "nosniff")
	headers.Set("Referrer-Policy", "no-referrer")
}
