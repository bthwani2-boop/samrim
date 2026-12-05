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
	BrowserCartGrantPath = "/v1/browser/sessions/customer-cart-grant"
	CartGrantReadPath    = "/v1/internal/browser/customer-cart-session"
	cartGrantLifetime    = 30 * time.Second
	cartOperationHeader  = "X-Bthwani-Cart-Operation"
)

// This purpose is accepted only by the Identity decision for DSH cart
// directory reads. The sealed value carries the current access digest, never
// the browser credential or an independently usable session.
var cartGrantPurpose = []byte("bthwani:v1:dsh:customer:GET:/v1/carts")

func purposeForCartOperation(headers http.Header) ([]byte, bool) {
	values := headers.Values(cartOperationHeader)
	if len(values) == 0 {
		return cartGrantPurpose, true
	}
	if len(values) != 1 {
		return nil, false
	}
	switch values[0] {
	case "getCurrentCustomerCart", "estimateCurrentCustomerCartMerchandise", "replaceCurrentCustomerCart",
		"listCurrentCustomerCheckoutIntents", "readCurrentCustomerCheckoutIntent", "recordCurrentCustomerCheckoutIntent":
		return []byte("bthwani:v1:dsh:customer:" + values[0]), true
	default:
		return nil, false
	}
}

type cartGrantCodec struct{ cipher.AEAD }

func newCartGrantCodec() (cartGrantCodec, error) {
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		return cartGrantCodec{}, err
	}
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return cartGrantCodec{}, err
	}
	seal, err := cipher.NewGCMWithRandomNonce(block)
	return cartGrantCodec{seal}, err
}

func (c cartGrantCodec) issue(digest [32]byte, expires time.Time, purpose []byte) string {
	var plain [40]byte
	copy(plain[:32], digest[:])
	binary.BigEndian.PutUint64(plain[32:], uint64(expires.Unix()))
	return base64.RawURLEncoding.EncodeToString(c.Seal(nil, nil, plain[:], purpose))
}

func (c cartGrantCodec) read(raw string, purpose []byte) ([32]byte, time.Time, error) {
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

func (h *browserSessionHTTP) issueCartGrant(w http.ResponseWriter, ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials, expected *SessionContext, expectedFamily string, purpose []byte) {
	if scope.role != "customer" || expected == nil || expectedFamily == "" {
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
	expires := time.Now().UTC().Add(cartGrantLifetime).Truncate(time.Second)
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
	}{h.cartGrants.issue(*credentials.access, expires, purpose), expires})
}

func (h *browserSessionHTTP) resolveCartGrant(w http.ResponseWriter, r *http.Request) {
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
	purpose, ok := purposeForCartOperation(r.Header)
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
	digest, expires, err := h.cartGrants.read(raw, purpose)
	if err != nil {
		deny()
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	principal, _, err := h.phone.owner.observeBrowserSession(ctx, browserSessionScope{role: "customer"}, browserSessionCredentials{access: &digest})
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
