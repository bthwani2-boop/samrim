package session

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"net/http"
	"strings"
	"time"
)

const (
	BrowserOwnerGrantPath = "/v1/browser/sessions/owner-grant"
	OwnerGrantReadPath    = "/v1/internal/browser/owner-session"
	ownerGrantLifetime    = 30 * time.Second
	ownerOperationHeader  = "X-Bthwani-Owner-Operation"
)

// Grants are scoped to one owner, role and exact operation.
type ownerGrantPurpose struct {
	role           string
	associatedData []byte
}

func purposeForOwnerOperation(headers http.Header) (ownerGrantPurpose, bool) {
	values := headers.Values(ownerOperationHeader)
	if len(values) != 1 {
		return ownerGrantPurpose{}, false
	}
	var role string
	switch values[0] {
	case "listCurrentCustomerCarts", "getCurrentCustomerCart", "estimateCurrentCustomerCartMerchandise", "replaceCurrentCustomerCart",
		"listCurrentCustomerCheckoutIntents", "readCurrentCustomerCheckoutIntent", "recordCurrentCustomerCheckoutIntent":
		role = "customer"
	case "getCurrentCaptainStanding":
		role = "captain"
	default:
		return ownerGrantPurpose{}, false
	}
	return ownerGrantPurpose{role: role, associatedData: []byte("bthwani:v1:dsh:" + role + ":" + values[0])}, true
}

type ownerGrantCodec struct{ cipher.AEAD }

func newOwnerGrantCodec() (ownerGrantCodec, error) {
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		return ownerGrantCodec{}, err
	}
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return ownerGrantCodec{}, err
	}
	seal, err := cipher.NewGCMWithRandomNonce(block)
	return ownerGrantCodec{seal}, err
}

func (c ownerGrantCodec) issue(digest [32]byte, expires time.Time, purpose []byte) string {
	var plain [40]byte
	copy(plain[:32], digest[:])
	binary.BigEndian.PutUint64(plain[32:], uint64(expires.Unix()))
	return base64.RawURLEncoding.EncodeToString(c.Seal(nil, nil, plain[:], purpose))
}

func (c ownerGrantCodec) read(raw string, purpose []byte) ([32]byte, time.Time, error) {
	var digest [32]byte
	if len(raw) != base64.RawURLEncoding.EncodedLen(40+c.Overhead()) {
		return digest, time.Time{}, ErrUnauthorized
	}
	sealed, err := base64.RawURLEncoding.Strict().DecodeString(raw)
	if err != nil || base64.RawURLEncoding.EncodeToString(sealed) != raw {
		return digest, time.Time{}, ErrUnauthorized
	}
	plain, err := c.Open(nil, nil, sealed, purpose)
	if err != nil || len(plain) != 40 {
		return digest, time.Time{}, ErrUnauthorized
	}
	expires := time.Unix(int64(binary.BigEndian.Uint64(plain[32:])), 0).UTC()
	if !expires.After(time.Now()) {
		return digest, time.Time{}, ErrUnauthorized
	}
	copy(digest[:], plain[:32])
	return digest, expires, nil
}

func (h *browserSessionHTTP) issueOwnerGrant(w http.ResponseWriter, ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials, expected *SessionContext, expectedFamily string, purpose ownerGrantPurpose) {
	if scope.role != purpose.role || expected == nil || expectedFamily == "" {
		browserFailure(w, ErrForbidden)
		return
	}
	principal, family, err := h.phone.owner.observeBrowserSession(ctx, scope, credentials)
	if err != nil {
		browserFailure(w, err)
		return
	}
	if principal.ActorID != expected.ActorID || family != expectedFamily {
		browserFailure(w, ErrPersistentContextChanged)
		return
	}
	expires := time.Now().UTC().Add(ownerGrantLifetime).Truncate(time.Second)
	if principal.ExpiresAt.Before(expires) {
		expires = principal.ExpiresAt.Truncate(time.Second)
	}
	if !expires.After(time.Now()) {
		browserFailure(w, ErrUnauthorized)
		return
	}
	respond(w, http.StatusOK, struct {
		Grant     string    `json:"grant"`
		ExpiresAt time.Time `json:"expiresAt"`
	}{h.ownerGrants.issue(*credentials.access, expires, purpose.associatedData), expires})
}

func (h *browserSessionHTTP) resolveOwnerGrant(w http.ResponseWriter, r *http.Request) {
	if !admitNativeTransport(w, r) {
		return
	}
	w.Header().Set("Allow", "GET")
	if r.Method != http.MethodGet {
		phoneError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
		return
	}
	if !admitEmptyRequest(r) {
		phoneError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	purpose, ok := purposeForOwnerOperation(r.Header)
	if !ok {
		phoneError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	deny := func() {
		w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
		browserFailure(w, ErrUnauthorized)
	}
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		deny()
		return
	}
	raw, ok := strings.CutPrefix(values[0], "Bearer ")
	if !ok {
		deny()
		return
	}
	digest, expires, err := h.ownerGrants.read(raw, purpose.associatedData)
	if err != nil {
		deny()
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	principal, _, err := h.phone.owner.observeBrowserSession(ctx, browserSessionScope{role: purpose.role}, browserSessionCredentials{access: &digest})
	if errors.Is(err, ErrUnauthorized) || !expires.After(time.Now()) {
		deny()
		return
	}
	if err != nil {
		browserFailure(w, err)
		return
	}
	if expires.Before(principal.ExpiresAt) {
		principal.ExpiresAt = expires
	}
	respond(w, http.StatusOK, principal)
}
