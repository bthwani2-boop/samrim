package discovery

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
)

const publicCursorMaxLength = 512

type pageCursor struct {
	Kind     string `json:"kind"`
	Scope    string `json:"scope"`
	After    string `json:"after"`
	Revision int64  `json:"revision"`
}

var (
	errStale   = errors.New("cursor is stale")
	errInvalid = errors.New("invalid cursor")
)

// An absent cursor starts a new traversal; an explicit empty one is invalid.
func validPublicCursorWire(raw string) bool {
	if len(raw) == 0 || len(raw) > publicCursorMaxLength {
		return false
	}
	for _, ch := range raw {
		if !(ch >= 'A' && ch <= 'Z' || ch >= 'a' && ch <= 'z' || ch >= '0' && ch <= '9' || ch == '_' || ch == '-') {
			return false
		}
	}
	return true
}

func validPublicCursorParam(r *http.Request) bool {
	values, present := r.URL.Query()["cursor"]
	return !present || len(values) == 1 && validPublicCursorWire(values[0])
}

// Preserve the emitted opaque token format and previously issued continuations.
func makeCursor(c pageCursor) string {
	b, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(b)
}

func parseCursor(raw, kind, scope string, rev int64) (string, error) {
	if raw == "" {
		return "", nil
	}
	if !validPublicCursorWire(raw) {
		return "", errInvalid
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(raw)
	if err != nil {
		return "", errInvalid
	}
	var c pageCursor
	// Exact re-encoding rejects ambiguous JSON and encoding aliases without
	// a second parser or a new token format.
	if json.Unmarshal(b, &c) != nil || makeCursor(c) != raw ||
		c.Kind != kind || c.Scope != scope || !validID(c.After) || c.Revision <= 0 {
		return "", errInvalid
	}
	if c.Revision != rev {
		return "", errStale
	}
	return c.After, nil
}

func cursorError(w http.ResponseWriter, err error) {
	if errors.Is(err, errStale) {
		errorJSON(w, http.StatusConflict, "STALE_CURSOR")
		return
	}
	errorJSON(w, http.StatusBadRequest, "INVALID_CURSOR")
}
