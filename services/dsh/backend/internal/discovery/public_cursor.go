package discovery

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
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

// An opaque continuation has two independent admission stages: its
// canonical wire format and route scope are checked before any owner read;
// its revision is resolved against the actual transaction snapshot.
func readPublicCursor(query url.Values, kind, scope string) (pageCursor, error) {
	values, present := query["cursor"]
	if !present {
		return pageCursor{}, nil
	}
	if len(values) != 1 || values[0] == "" {
		return pageCursor{}, errInvalid
	}
	return decodePublicCursor(values[0], kind, scope)
}

// Preserve the emitted opaque token format and previously issued continuations.
func makeCursor(c pageCursor) string {
	b, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodePublicCursor(raw, kind, scope string) (pageCursor, error) {
	if !validPublicCursorWire(raw) {
		return pageCursor{}, errInvalid
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(raw)
	if err != nil {
		return pageCursor{}, errInvalid
	}
	var c pageCursor
	// Exact re-encoding rejects ambiguous JSON and encoding aliases without
	// a second parser or a new token format. The revision uses the same
	// closed domain as the SQL owner and public page contract.
	if json.Unmarshal(b, &c) != nil || makeCursor(c) != raw ||
		c.Kind != kind || c.Scope != scope || !publicid.Valid(c.After) ||
		!jsonwire.ValidVersion(c.Revision) {
		return pageCursor{}, errInvalid
	}
	return c, nil
}

func (c pageCursor) after(revision int64) (string, error) {
	if c.After == "" {
		return "", nil
	}
	if c.Revision != revision {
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
