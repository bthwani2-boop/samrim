package wallet

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"encoding/pem"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	sessionPath           = "/v1/sessions/current"
	financePermissionPath = "/v1/operators/me/permissions/finance"
)

type principal struct {
	ActorID string    `json:"actorId"`
	Role    string    `json:"role"`
	Expires time.Time `json:"sessionExpiresAt"`
}

// Wire evidence is separate from the admitted, nanosecond-exact principal.
// Both ordinary and agreement owner responses consume this one admission.
type identityPrincipalReceipt struct {
	ActorID string         `json:"actorId"`
	Role    string         `json:"role"`
	Expires jsontext.Value `json:"sessionExpiresAt"`
}

func identityExpiry(raw jsontext.Value) (time.Time, bool) {
	// Identity's Go producer cannot emit more than nine fractional digits.
	// Keep the original wire value until the native strict decoder has
	// admitted it; do not accept time.Parse's silent loss of precision.
	var stamp string
	var expires time.Time
	if json.Unmarshal(raw, &stamp) != nil || json.Unmarshal(raw, &expires) != nil {
		return time.Time{}, false
	}
	if _, fraction, found := strings.Cut(stamp, "."); found {
		end := strings.IndexAny(fraction, "Z+-")
		if end < 1 || end > 9 {
			return time.Time{}, false
		}
	}
	return expires, !expires.IsZero()
}

func (receipt identityPrincipalReceipt) admit(ctx context.Context) (principal, bool) {
	expires, valid := identityExpiry(receipt.Expires)
	if !valid || !validActorID(receipt.ActorID) || ctx.Err() != nil || !expires.After(time.Now()) {
		return principal{}, false
	}
	switch receipt.Role {
	case "customer", "merchant", "captain", "operator":
		return principal{ActorID: receipt.ActorID, Role: receipt.Role, Expires: expires}, true
	default:
		return principal{}, false
	}
}

type identityReader struct {
	endpoint      string
	client        *http.Client
	grantEndpoint string
	grantClient   *http.Client
}

// Select precisely one isolated runtime boundary.
func newIdentityReader(origin string, containerMode bool) (identityReader, error) {
	if containerMode {
		if origin != "http://identity:3302" {
			return identityReader{}, errors.New("WLT requires the isolated container Identity origin")
		}
	} else if !validLoopbackOwnerOrigin(origin) {
		return identityReader{}, errors.New("WLT requires the isolated Identity loopback origin")
	}
	reader := identityReader{endpoint: origin + sessionPath, client: isolatedOwnerClient}
	// Only native loopback fixtures mount grant verification on HTTP.
	// Containers must never resolve grants on the public/native listener.
	if !containerMode {
		reader.grantEndpoint = origin + "/v1/internal/browser/owner-session"
		reader.grantClient = isolatedOwnerClient
	}
	return reader, nil
}

// The container-only grant channel trusts an explicit public certificate.
// No ambient trust, proxy, HTTP fallback or other owner's private keys.
func (identity identityReader) withGrantVerifier(publicCA string, required bool, containerMode bool) (identityReader, error) {
	if !containerMode {
		if publicCA != "" {
			return identityReader{}, errors.New("WLT container grant trust is not admitted in loopback mode")
		}
		return identity, nil
	}
	if publicCA == "" {
		if required {
			return identityReader{}, errors.New("WLT isolated browser grant verifier trust is required")
		}
		return identity, nil
	}
	if len(publicCA) > 16384 {
		return identityReader{}, errors.New("WLT grant verifier trust rejected")
	}
	raw := []byte(strings.TrimSpace(publicCA))
	if !bytes.HasPrefix(raw, []byte("-----BEGIN CERTIFICATE-----")) || bytes.Count(raw, []byte("-----BEGIN ")) != 1 {
		return identityReader{}, errors.New("WLT grant verifier trust rejected")
	}
	block, rest := pem.Decode(raw)
	if block == nil || block.Type != "CERTIFICATE" || len(block.Headers) != 0 || len(bytes.TrimSpace(rest)) != 0 {
		return identityReader{}, errors.New("WLT grant verifier trust rejected")
	}
	certificate, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return identityReader{}, errors.New("WLT grant verifier trust rejected")
	}
	roots := x509.NewCertPool()
	roots.AddCert(certificate)
	client := ownerHTTPClient(2*time.Second, 2*time.Second, true)
	transport := client.Transport.(*http.Transport)
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots, ServerName: "identity"}
	transport.TLSHandshakeTimeout = 2 * time.Second
	identity.grantEndpoint = "https://identity:3343/v1/internal/browser/owner-session"
	identity.grantClient = client
	return identity, nil
}

func (identity identityReader) readGrant(ctx context.Context, auth, operation string, destination any, contract ownerDocumentContract) (int, error) {
	return requestOwnerDocument(ctx, identity.grantClient, identity.grantEndpoint, auth, destination, smallOwnerReplyLimit, contract, operation)
}

// The existing private owner resolver must reject an unauthenticated
// contracted request. This checks connectivity and admission, not authority.
func (identity identityReader) checkGrantReadiness(ctx context.Context) error {
	status, err := identity.readGrant(ctx, "", "getCurrentCustomerWalletBalance", nil, identityGrantReadinessDocument)
	if err != nil || status != http.StatusUnauthorized {
		return errors.New("Identity browser grant verifier unavailable")
	}
	return nil
}

func validOwnerGrant(header string) bool {
	token, ok := strings.CutPrefix(header, "Bearer ")
	if !ok || len(token) != 91 {
		return false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(token)
	return err == nil && len(decoded) == 68 && base64.RawURLEncoding.EncodeToString(decoded) == token
}

func validBearer(header string) bool {
	token, ok := strings.CutPrefix(header, "Bearer ")
	if !ok || len(token) != 43 || strings.ContainsRune(token, 13) || strings.ContainsRune(token, 10) {
		return false
	}
	digest, err := base64.RawURLEncoding.Strict().DecodeString(token)
	return err == nil && len(digest) == 32
}

// admitAuthorization applies the same unambiguous credential boundary to all
// HTTP reads and commands. The actual session and authority remain with Identity.
func admitAuthorization(headers http.Header) (string, bool) {
	values := headers.Values("Authorization")
	if len(values) != 1 || (!validBearer(values[0]) && !validOwnerGrant(values[0])) {
		return "", false
	}
	return values[0], true
}

// Identity owns the opaque actor identifier; never normalize it in WLT.
func validActorID(id string) bool {
	return id != "" && len(id) <= 128 && utf8.ValidString(id) &&
		strings.TrimSpace(id) == id && !strings.ContainsFunc(id, unicode.IsControl)
}

// resolveOperation admits the Identity evidence required by the WLT role.
// Browser resolution is bound to the exact owner operation. Native Finance
// requires a current explicit permission, not merely an Operator session.
// Only Store-scoped consumers use the returned standing credential.
func (identity identityReader) resolveOperation(ctx context.Context, auth, role, operation string) (principal, string, int) {
	switch role {
	case "customer", "captain", "merchant", "operator":
	default:
		return principal{}, "", http.StatusForbidden
	}
	if !validOwnerGrant(auth) {
		var actor principal
		var status int
		if role == "operator" {
			actor, status = identity.readNativeFinance(ctx, auth)
		} else {
			actor, status = identity.readNativePrincipal(ctx, auth, role)
		}
		if status != http.StatusOK {
			return principal{}, "", status
		}
		return actor, auth, http.StatusOK
	}
	if operation == "" {
		return principal{}, "", http.StatusUnauthorized
	}
	type standingReceipt struct {
		identityPrincipalReceipt
		StandingGrant string `json:"standingGrant"`
	}
	var receipt identityPrincipalReceipt
	var standing, permission string
	var status int
	var err error
	switch role {
	case "operator":
		var finance struct {
			standingReceipt
			Permission string `json:"permission"`
		}
		status, err = identity.readGrant(ctx, auth, operation, &finance, identityFinanceDocument)
		receipt, standing, permission = finance.identityPrincipalReceipt, finance.StandingGrant, finance.Permission
	case "merchant":
		var merchant standingReceipt
		status, err = identity.readGrant(ctx, auth, operation, &merchant, identitySessionDocument)
		receipt, standing = merchant.identityPrincipalReceipt, merchant.StandingGrant
	default:
		status, err = identity.readGrant(ctx, auth, operation, &receipt, identitySessionDocument)
	}
	if err != nil {
		return principal{}, "", http.StatusServiceUnavailable
	}
	if status != http.StatusOK {
		return principal{}, "", status
	}
	actor, valid := receipt.admit(ctx)
	if !valid {
		return principal{}, "", http.StatusServiceUnavailable
	}
	if role == "operator" || role == "merchant" {
		standingAuth := "Bearer " + standing
		if actor.Role != role || (role == "operator" && permission != "finance") ||
			!validOwnerGrant(standingAuth) || standingAuth == auth {
			return principal{}, "", http.StatusServiceUnavailable
		}
		return actor, standingAuth, http.StatusOK
	}
	if actor.Role != role {
		return principal{}, "", http.StatusForbidden
	}
	return actor, "", http.StatusOK
}

// Non-Store-scoped operations consume only the admitted principal; they
// cannot forward the delegated Store credential.
func (identity identityReader) readOperation(ctx context.Context, auth, role, operation string) (principal, int) {
	actor, _, status := identity.resolveOperation(ctx, auth, role, operation)
	return actor, status
}

func (identity identityReader) readNativePrincipal(ctx context.Context, auth, role string) (principal, int) {
	var receipt identityPrincipalReceipt
	status := identity.readNative(ctx, auth, &receipt, identitySessionDocument)
	if status != http.StatusOK {
		return principal{}, status
	}
	actor, valid := receipt.admit(ctx)
	if !valid {
		return principal{}, http.StatusServiceUnavailable
	}
	if actor.Role != role {
		return principal{}, http.StatusForbidden
	}
	return actor, http.StatusOK
}

// The explicit Finance grant is bracketed by current Identity sessions.
// A delayed grant cannot revive a revoked, expired or replaced session.
func (identity identityReader) readNativeFinance(ctx context.Context, auth string) (principal, int) {
	before, status := identity.readNativePrincipal(ctx, auth, "operator")
	if status != http.StatusOK {
		return principal{}, status
	}
	// Both the grant and the final session read belong to this observation.
	ctx, cancel := context.WithDeadline(ctx, before.Expires)
	defer cancel()
	var grant struct {
		ActorID    string `json:"actorId"`
		Permission string `json:"permission"`
	}
	if status = identity.readNative(ctx, auth, &grant, identityFinanceDocument); status != http.StatusOK {
		return principal{}, status
	}
	if !validActorID(grant.ActorID) {
		return principal{}, http.StatusServiceUnavailable
	}
	// Validate the owner contract before classifying a scope mismatch.
	switch grant.Permission {
	case "operations", "merchant", "catalog", "marketing", "finance", "hr", "platform_policies":
	default:
		return principal{}, http.StatusServiceUnavailable
	}
	if grant.ActorID != before.ActorID || grant.Permission != "finance" {
		return principal{}, http.StatusForbidden
	}
	after, status := identity.readNativePrincipal(ctx, auth, "operator")
	if status != http.StatusOK {
		return principal{}, status
	}
	return reconcilePrincipal(ctx, before, after)
}

// Repeated observations narrow the same verified session's lifetime. A
// later receipt cannot extend authority already admitted for this request.
func reconcilePrincipal(ctx context.Context, before, after principal) (principal, int) {
	if ctx.Err() != nil {
		return principal{}, http.StatusServiceUnavailable
	}
	now := time.Now()
	if before.ActorID != after.ActorID || before.Role != after.Role ||
		!before.Expires.After(now) || !after.Expires.After(now) {
		return principal{}, http.StatusUnauthorized
	}
	if before.Expires.Before(after.Expires) {
		after.Expires = before.Expires
	}
	return after, http.StatusOK
}

func (identity identityReader) readNative(ctx context.Context, auth string, destination any, contract ownerDocumentContract) int {
	if !validBearer(auth) {
		return http.StatusUnauthorized
	}
	endpoint := identity.endpoint
	switch contract {
	case identitySessionDocument:
	case identityFinanceDocument:
		endpoint = strings.TrimSuffix(endpoint, sessionPath) + financePermissionPath
	default:
		return http.StatusServiceUnavailable
	}
	status, err := requestOwnerDocument(ctx, identity.client, endpoint, auth, destination, smallOwnerReplyLimit, contract)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	return status
}

// Development readiness grants no session, serving or financial authority.
func (identity identityReader) checkHealth(ctx context.Context) error {
	origin, ok := strings.CutSuffix(identity.endpoint, sessionPath)
	if !ok {
		return errors.New("Identity development dependency unavailable")
	}
	var health struct {
		Status string `json:"status"`
	}
	status, err := requestOwnerDocument(ctx, identity.client, origin+"/health", "", &health, smallOwnerReplyLimit, identityHealthDocument)
	if err != nil || status != http.StatusOK || health.Status != "ok" {
		return errors.New("Identity development dependency unavailable")
	}
	return nil
}

// Agreement domain admission supplies the role and exact operation. Identity
// evidence is resolved by the same WLT authority used for other operations.
func (identity identityReader) agreementPrincipal(ctx context.Context, auth string, operation agreementOperation) (principal, string, int) {
	stage, valid := operation.stage()
	if !valid {
		return principal{}, "", http.StatusUnauthorized
	}
	role := "merchant"
	if stage == financeStage {
		role = "operator"
	}
	return identity.resolveOperation(ctx, auth, role, string(operation))
}
