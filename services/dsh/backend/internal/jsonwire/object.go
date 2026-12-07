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

// ResponseProfile describes the existing DSH wire representations, not
// business outcomes. The Store contract is the original default. The other
// profiles preserve each admitted error envelope, media type, and JSON bytes.
type ResponseProfile uint8

const (
	StoreResponse ResponseProfile = iota
	ErrorResponse
	PlainErrorResponse
	EmployeeResponse
)

// WriteJSON is the only JSON response encoder. Encode before committing any
// status or body; serialization failure is an unavailable/unknown response,
// not a success or a claim that an owner transaction rolled back.
func WriteJSON(w http.ResponseWriter, status int, value any, profiles ...ResponseProfile) {
	profile := StoreResponse
	if len(profiles) == 1 {
		profile = profiles[0]
	}
	media := "application/json; charset=utf-8"
	fallback := `{"code":"STORE_OWNER_UNAVAILABLE"}`
	switch profile {
	case ErrorResponse:
		fallback = `{"error":"OWNER_UNAVAILABLE"}`
	case PlainErrorResponse:
		media = "application/json"
		fallback = `{"error":"OWNER_UNAVAILABLE"}`
	case EmployeeResponse:
		media = "application/json"
		fallback = `{"code":"EMPLOYEE_OWNER_UNAVAILABLE"}`
	}
	var data []byte
	var err error
	if len(profiles) > 1 || profile > EmployeeResponse {
		err = errors.New("invalid response profile")
	} else if profile == EmployeeResponse {
		// The Employee contract already uses native JSON v2 compact bytes.
		data, err = jsonv2.Marshal(value)
	} else {
		data, err = json.Marshal(value)
	}
	if err != nil {
		status = http.StatusServiceUnavailable
		data = []byte(fallback)
		w.Header().Del("WWW-Authenticate")
	}
	w.Header().Set("Content-Type", media)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	if profile != EmployeeResponse {
		data = append(data, '\n')
	}
	w.WriteHeader(status)
	_, _ = w.Write(data)
}
