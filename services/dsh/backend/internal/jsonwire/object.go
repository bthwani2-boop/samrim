package jsonwire

import (
	"bytes"
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"errors"
	"net/http"
)

// DecodeObject admits a single bounded strict JSON object. When required
// members are specified, they must all be present and every supplied member
// must be non-null. This preserves contracts that distinguish absent, null,
// and explicit zero/false without a second domain-specific decoder.
// With no required members, the typed domain retains its own null semantics.
func DecodeObject(w http.ResponseWriter, r *http.Request, limit int64, target any, required ...string) error {
	invalid := errors.New("invalid JSON command object")
	body, ok := ReadCommand(w, r, limit)
	body = bytes.Trim(body, " \t\r\n")
	if !ok || len(body) == 0 || body[0] != '{' {
		return invalid
	}
	if len(required) != 0 {
		var members map[string]jsontext.Value
		if jsonv2.Unmarshal(body, &members) != nil {
			return invalid
		}
		for _, member := range members {
			if bytes.Equal(bytes.Trim(member, " \t\r\n"), []byte("null")) {
				return invalid
			}
		}
		for _, name := range required {
			if _, exists := members[name]; !exists {
				return invalid
			}
		}
	}
	if jsonv2.Unmarshal(body, target, jsonv2.RejectUnknownMembers(true)) != nil {
		return invalid
	}
	return nil
}

func WriteJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
