package jsonwire

import (
	"bytes"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"net/http"
)

// DecodeObject admits a single bounded strict JSON object.
func DecodeObject(w http.ResponseWriter, r *http.Request, limit int64, target any) error {
	body, ok := ReadCommand(w, r, limit)
	body = bytes.Trim(body, " \t\r\n")
	if !ok || len(body) == 0 || body[0] != '{' || jsonv2.Unmarshal(body, target, jsonv2.RejectUnknownMembers(true)) != nil {
		return errors.New("invalid JSON command object")
	}
	return nil
}

func WriteJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
