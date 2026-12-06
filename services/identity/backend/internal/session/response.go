package session

import (
	"encoding/json"
	"net/http"
)

func respond(w http.ResponseWriter, status int, value any) {
	// Serialize the entire response before publishing HTTP status. An encoding
	// failure means the receipt is unavailable, not that a durable effect
	// rolled back. Keep existing owner cookie transitions and CORS headers.
	data, err := json.Marshal(value)
	if err != nil {
		status = http.StatusServiceUnavailable
		data = []byte("{\"error\":\"OWNER_UNAVAILABLE\"}")
		w.Header().Del("WWW-Authenticate")
	}
	noStore(w)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(append(data, '\n'))
}

func noStore(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
}
