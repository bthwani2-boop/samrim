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

// ResponseProfile preserves each admitted DSH response contract. Profiles
// choose representation, never business authority or JSON validity.
type ResponseProfile uint8

const (
	StoreResponse ResponseProfile = iota
	ErrorResponse
	PlainErrorResponse
	EmployeeResponse
)

// WriteJSON admits the complete strict JSON document before publishing a
// status. Preserve the original profile's field, escaping and framing
// semantics without allowing legacy Unicode replacement or duplicate names.
// An unavailable receipt does not imply rollback of a committed operation.
func WriteJSON(w http.ResponseWriter, status int, value any, profiles ...ResponseProfile) {
	profile := StoreResponse
	if len(profiles) == 1 {
		profile = profiles[0]
	}

	media := "application/json; charset=utf-8"
	fallback := "{\"code\":\"STORE_OWNER_UNAVAILABLE\"}"
	switch profile {
	case ErrorResponse:
		fallback = "{\"error\":\"OWNER_UNAVAILABLE\"}"
	case PlainErrorResponse:
		media = "application/json"
		fallback = "{\"error\":\"OWNER_UNAVAILABLE\"}"
	case EmployeeResponse:
		media = "application/json"
		fallback = "{\"code\":\"EMPLOYEE_OWNER_UNAVAILABLE\"}"
	}

	var data []byte
	var err error
	if len(profiles) > 1 || profile > EmployeeResponse {
		err = errors.New("invalid response profile")
	} else {
		var options []jsonv2.Options
		if profile != EmployeeResponse {
			options = append(options, json.DefaultOptionsV1())
		}
		options = append(options, jsontext.AllowInvalidUTF8(false), jsontext.AllowDuplicateNames(false))
		data, err = jsonv2.Marshal(value, options...)
	}

	headers := w.Header()
	if err != nil {
		status = http.StatusServiceUnavailable
		data = []byte(fallback)
		headers.Del("WWW-Authenticate")
	}
	headers.Set("Content-Type", media)
	headers.Set("Cache-Control", "no-store")
	headers.Set("X-Content-Type-Options", "nosniff")
	if status == http.StatusUnauthorized {
		headers.Set("WWW-Authenticate", "Bearer realm=\"dsh\"")
	}
	if profile != EmployeeResponse {
		data = append(data, '\n')
	}
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

// WriteOwnerError publishes the error envelope used by DSH fulfillment
// endpoints. It does not decide whether the caller is authorized.
func WriteOwnerError(w http.ResponseWriter, status int, code string) {
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	WriteJSON(w, status, map[string]string{"error": code}, ErrorResponse)
}

// WriteOwnerAuthStatus maps a failed owner credential observation to refusal.
func WriteOwnerAuthStatus(w http.ResponseWriter, status int) {
	switch status {
	case http.StatusUnauthorized:
		WriteOwnerError(w, http.StatusUnauthorized, "UNAUTHORIZED")
	case http.StatusForbidden:
		WriteOwnerError(w, http.StatusForbidden, "FORBIDDEN")
	default:
		WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	}
}

// WriteOwnerCommandFailure preserves the common SQLSTATE contract while the
// domain owns its conflict code and any additional business outcomes.
func WriteOwnerCommandFailure(w http.ResponseWriter, err error, conflictCode string) {
	var failure interface{ SQLState() string }
	if errors.As(err, &failure) {
		switch failure.SQLState() {
		case "42501":
			WriteOwnerError(w, http.StatusForbidden, "FORBIDDEN")
			return
		case "23505", "23514":
			WriteOwnerError(w, http.StatusConflict, conflictCode)
			return
		}
	}
	WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
}
