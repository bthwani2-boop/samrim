package wallet

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	json "encoding/json/v2"
	"encoding/pem"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	sessionPath           = "/v1/sessions/current"
	financePermissionPath = "/v1/operators/me/permissions/finance"
	identityReplyLimit    = 4096
	maxOwnerReplyLimit    = 262144
)

type principal struct {
	ActorID string    `json:"actorId"`
	Role    string    `json:"role"`
	Expires time.Time `json:"sessionExpiresAt"`
}

type identityReader struct {
	endpoint      string
	client        *http.Client
	grantEndpoint string
	grantClient   *http.Client
}

// The caller selects its actual owner contract, not a guessed contract from
// an HTTP status or a shared error vocabulary. Public health and provider
// evidence admit only successful documents.
type ownerDocumentContract uint8

const (
	identitySessionDocument ownerDocumentContract = iota + 1
	identityFinanceDocument
	identityGrantReadinessDocument
	dshStandingDocument
	identityHealthDocument
	dshHealthDocument
	dshCaptainStandingDocument
	sandboxProviderDocument
)

// Isolated direct owners emit uncompressed JSON. Never silently decompress,
// follow redirects, or use an ambient proxy for authority-bearing evidence.
func ownerHTTPClient(dialTimeout, totalTimeout time.Duration, keepAlive bool) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			Proxy:                  nil,
			DialContext:            (&net.Dialer{Timeout: dialTimeout, KeepAlive: 30 * time.Second}).DialContext,
			DisableCompression:     true,
			DisableKeepAlives:      !keepAlive,
			MaxIdleConns:           16,
			IdleConnTimeout:        90 * time.Second,
			MaxResponseHeaderBytes: 16384,
		},
		Timeout:       totalTimeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
	}
}

var isolatedOwnerClient = ownerHTTPClient(2*time.Second, 2*time.Second, true)

func validLoopbackOwnerOrigin(origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" ||
		u.User != nil || u.Path != "" || u.RawPath != "" || u.RawQuery != "" ||
		u.Fragment != "" || u.Opaque != "" || u.ForceQuery || u.String() != origin {
		return false
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	return err == nil && port > 0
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
	return requestOwnerDocument(ctx, identity.grantClient, identity.grantEndpoint, auth, destination, identityReplyLimit, contract, operation)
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
func admitAuthorization(headers http.Header, grantAllowed ...bool) (string, bool) {
	values := headers.Values("Authorization")
	if len(values) != 1 || (!validBearer(values[0]) && !(len(grantAllowed) == 1 && grantAllowed[0] && validOwnerGrant(values[0]))) {
		return "", false
	}
	return values[0], true
}

// Identity owns the opaque actor identifier; never normalize it in WLT.
func validActorID(id string) bool {
	return id != "" && len(id) <= 128 && utf8.ValidString(id) &&
		strings.TrimSpace(id) == id && !strings.ContainsFunc(id, unicode.IsControl)
}

func (identity identityReader) read(ctx context.Context, auth string) (principal, int) {
	return identity.readRole(ctx, auth, "customer")
}

func (identity identityReader) readRole(ctx context.Context, auth, role string) (principal, int) {
	return identity.readOperation(ctx, auth, role, "")
}

func (identity identityReader) readOperation(ctx context.Context, auth, role, operation string) (principal, int) {
	var actor principal
	var status int
	if validOwnerGrant(auth) {
		if operation == "" {
			return principal{}, http.StatusUnauthorized
		}
		code, err := identity.readGrant(ctx, auth, operation, &actor, identitySessionDocument)
		if err != nil {
			return principal{}, http.StatusServiceUnavailable
		}
		status = code
	} else {
		status = identity.readBoundedOwner(ctx, auth, identity.endpoint, &actor, identityReplyLimit, identitySessionDocument)
	}
	if status != http.StatusOK {
		return principal{}, status
	}
	if !validActorID(actor.ActorID) || !actor.Expires.After(time.Now()) {
		return principal{}, http.StatusServiceUnavailable
	}
	// An unknown role is invalid owner evidence, not a verified denial.
	switch actor.Role {
	case "customer", "merchant", "captain", "operator":
	default:
		return principal{}, http.StatusServiceUnavailable
	}
	if actor.Role != role {
		return principal{}, http.StatusForbidden
	}
	return actor, http.StatusOK
}

// The explicit Finance grant is bracketed by current Identity sessions.
// A delayed grant cannot revive a revoked, expired or replaced session.
func (identity identityReader) finance(ctx context.Context, auth string) (principal, int) {
	before, status := identity.readRole(ctx, auth, "operator")
	if status != http.StatusOK {
		return principal{}, status
	}
	var grant struct {
		ActorID    string `json:"actorId"`
		Permission string `json:"permission"`
	}
	endpoint := strings.TrimSuffix(identity.endpoint, sessionPath) + financePermissionPath
	if status = identity.readBoundedOwner(ctx, auth, endpoint, &grant, identityReplyLimit, identityFinanceDocument); status != http.StatusOK {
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
	after, status := identity.readRole(ctx, auth, "operator")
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

func (identity identityReader) readBoundedOwner(ctx context.Context, auth, endpoint string, destination any, limit int64, contract ownerDocumentContract) int {
	if !validBearer(auth) {
		return http.StatusUnauthorized
	}
	status, err := requestOwnerDocument(ctx, identity.client, endpoint, auth, destination, limit, contract)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	return status
}

// Development readiness grants no session, serving or financial authority.
func CheckDevelopmentIdentityHealth(ctx context.Context, origin string) error {
	if origin != "http://identity:3302" && !validLoopbackOwnerOrigin(origin) {
		return errors.New("invalid isolated Identity health origin")
	}
	var health struct {
		Status string `json:"status"`
	}
	status, err := requestOwnerDocument(ctx, isolatedOwnerClient, origin+"/health", "", &health, identityReplyLimit, identityHealthDocument)
	if err != nil || status != http.StatusOK || health.Status != "ok" {
		return errors.New("Identity development dependency unavailable")
	}
	return nil
}

// CheckDevelopmentDSHHealth verifies only DSH's public readiness document.
// It cannot attest Store standing or grant financial authority.
func CheckDevelopmentDSHHealth(ctx context.Context, origin string) error {
	if origin != "http://dsh:8080" && !validLoopbackOwnerOrigin(origin) {
		return errors.New("invalid isolated DSH health origin")
	}
	var health struct {
		Service string `json:"service"`
		Status  string `json:"status"`
	}
	status, err := requestOwnerDocument(ctx, isolatedOwnerClient, origin+"/health", "", &health, identityReplyLimit, dshHealthDocument)
	if err != nil || status != http.StatusOK || health.Service != "dsh" || health.Status != "ok" {
		return errors.New("DSH development dependency unavailable")
	}
	return nil
}

// A status is returned without an error only after the complete response
// representation establishes the selected owner's success or denial.
// Unconfirmed responses are not evidence of a revoked credential or grant.
func requestOwnerDocument(ctx context.Context, client *http.Client, endpoint, auth string, destination any, limit int64, contract ownerDocumentContract, operation ...string) (int, error) {
	if client == nil || ctx.Err() != nil || contract < identitySessionDocument || contract > sandboxProviderDocument {
		return 0, errors.New("owner request unavailable")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return 0, err
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Accept-Encoding", "identity")
	request.Header.Set("Cache-Control", "no-store")
	if auth != "" {
		request.Header.Set("Authorization", auth)
	}
	if len(operation) != 0 || contract == identityGrantReadinessDocument {
		if len(operation) != 1 || operation[0] == "" || !strings.HasSuffix(endpoint, "/v1/internal/browser/owner-session") {
			return 0, errors.New("invalid owner grant request")
		}
		if contract == identityGrantReadinessDocument {
			if auth != "" || operation[0] != "getCurrentCustomerWalletBalance" || destination != nil {
				return 0, errors.New("invalid owner readiness request")
			}
		} else if !validOwnerGrant(auth) || (contract != identitySessionDocument && contract != identityFinanceDocument) {
			return 0, errors.New("invalid owner grant request")
		}
		request.Header.Set("X-Bthwani-Owner-Operation", operation[0])
	}
	response, err := client.Do(request)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	// Every admitted owner document, including synthetic provider evidence,
	// uses the same uncached response profile. A cacheable funding receipt
	// cannot establish the current provider state required for posting.
	if !admitsOwnerToken(response.Header.Values("Cache-Control"), "no-store") {
		return 0, errors.New("invalid owner cache policy")
	}
	if contract == identityGrantReadinessDocument && response.StatusCode != http.StatusUnauthorized {
		return 0, errors.New("unexpected grant readiness result")
	}
	if response.StatusCode == http.StatusOK {
		err = decodeBoundedOwnerReply(response, destination, limit)
	} else {
		err = decodeOwnerDenial(response, contract, limit)
	}
	if err != nil {
		return 0, err
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	return response.StatusCode, nil
}

// Identity and DSH publish different exact error envelopes. The session
// endpoint does not publish 403; only the permission endpoint does.
// A denial never populates the caller's success destination.
func decodeOwnerDenial(response *http.Response, contract ownerDocumentContract, limit int64) error {
	field, code := "", ""
	switch contract {
	case identitySessionDocument, identityFinanceDocument, identityGrantReadinessDocument:
		field = "error"
		switch response.StatusCode {
		case http.StatusUnauthorized:
			challenge := response.Header.Values("WWW-Authenticate")
			if len(challenge) != 1 || challenge[0] != "Bearer realm=\"identity\"" {
				return errors.New("invalid Identity bearer challenge")
			}
			code = "UNAUTHORIZED"
		case http.StatusForbidden:
			if contract == identityFinanceDocument {
				code = "FORBIDDEN"
			}
		}
	case dshCaptainStandingDocument:
		field = "error"
		switch response.StatusCode {
		case http.StatusUnauthorized:
			challenge := response.Header.Values("WWW-Authenticate")
			if len(challenge) != 1 || challenge[0] != `Bearer realm="dsh"` {
				return errors.New("invalid DSH bearer challenge")
			}
			code = "UNAUTHORIZED"
		case http.StatusForbidden:
			var denial map[string]string
			if err := decodeBoundedOwnerReply(response, &denial, limit); err != nil {
				return err
			}
			if len(denial) != 1 || (denial["error"] != "FORBIDDEN" && denial["error"] != "CAPTAIN_NOT_ELIGIBLE") {
				return errors.New("invalid Captain standing denial")
			}
			return nil
		}
	case dshStandingDocument:
		field = "code"
		switch response.StatusCode {
		case http.StatusUnauthorized:
			code = "UNAUTHENTICATED"
		case http.StatusForbidden:
			code = "STORE_OPERATION_FORBIDDEN"
		}
	}
	if code == "" {
		return errors.New("unconfirmed owner response status")
	}
	var denial map[string]string
	if err := decodeBoundedOwnerReply(response, &denial, limit); err != nil {
		return err
	}
	if len(denial) != 1 || denial[field] != code {
		return errors.New("invalid owner denial document")
	}
	return nil
}

// Owner control fields use HTTP ASCII syntax, not Unicode case equivalence.
// In particular, Unicode folding must not turn an invalid directive into
// an admitted no-store token. HTTP optional whitespace is SP or HTAB.
func asciiOwnerField(value string) bool {
	return !strings.ContainsFunc(value, func(r rune) bool {
		return r != '\t' && (r < ' ' || r > '~')
	})
}

func admitsOwnerToken(values []string, token string) bool {
	return len(values) == 1 && asciiOwnerField(values[0]) && strings.EqualFold(values[0], token)
}

// admitsJSONMedia admits only the HTTP JSON profile shared by the owner contracts:
// one media value, ASCII whitespace and at most one explicit UTF-8 charset.
func admitsJSONMedia(values []string) bool {
	if len(values) != 1 || !asciiOwnerField(values[0]) {
		return false
	}
	media, parameter, found := strings.Cut(strings.ToLower(values[0]), ";")
	if strings.Trim(media, " \t") != "application/json" {
		return false
	}
	if !found {
		return true
	}
	name, value, assigned := strings.Cut(parameter, "=")
	value = strings.Trim(value, " \t")
	return assigned && strings.Trim(name, " \t") == "charset" &&
		(value == "utf-8" || value == `"utf-8"`)
}

// net/http owns HTTP framing. Admit one complete bounded JSON object and
// its initial metadata, never a late redefinition of response controls.
func decodeBoundedOwnerReply(response *http.Response, destination any, limit int64) error {
	if response == nil || response.Body == nil || limit <= 0 || limit > maxOwnerReplyLimit {
		return errors.New("invalid owner response bound")
	}
	length := response.ContentLength
	encodings := response.Header.Values("Content-Encoding")
	contentTypes := response.Header.Values("Content-Type")
	if response.Uncompressed ||
		(len(encodings) != 0 && !admitsOwnerToken(encodings, "identity")) ||
		length < -1 || length == 0 || length > limit ||
		(len(response.TransferEncoding) != 0 &&
			(len(response.TransferEncoding) != 1 || response.TransferEncoding[0] != "chunked" || length != -1)) {
		return errors.New("invalid owner response representation")
	}
	if !admitsJSONMedia(contentTypes) {
		return errors.New("invalid owner response media type")
	}
	ceiling := limit
	if length >= 0 {
		ceiling = length
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, ceiling+1))
	if err != nil || int64(len(body)) > ceiling || (length >= 0 && int64(len(body)) != length) {
		return errors.New("invalid owner response size")
	}
	for _, field := range []string{"Cache-Control", "Content-Type", "Content-Encoding", "WWW-Authenticate"} {
		if _, present := response.Trailer[http.CanonicalHeaderKey(field)]; present {
			return errors.New("invalid owner response trailer")
		}
	}
	trimmed := bytes.Trim(body, " \t\r\n")
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("owner response must be a JSON object")
	}
	// JSON v2 rejects duplicate names, invalid Unicode and unknown members.
	return json.Unmarshal(body, destination, json.RejectUnknownMembers(true))
}

func (identity identityReader) operationRead(role, operation string) func(context.Context, string) (principal, int) {
	return func(ctx context.Context, auth string) (principal, int) {
		return identity.readOperation(ctx, auth, role, operation)
	}
}

// The same Identity access digest authorizes WLT and a narrower DSH read.
// The DSH grant has no ability to invoke a WLT operation.
func (identity identityReader) merchantAgreement(ctx context.Context, auth, operation string) (principal, string, int) {
	if !validOwnerGrant(auth) {
		actor, status := identity.readRole(ctx, auth, "merchant")
		return actor, auth, status
	}
	if operation != "getOwnedMerchantCommercialAgreementReview" && operation != "recordIsolatedMerchantAgreementDecision" {
		return principal{}, "", http.StatusUnauthorized
	}
	var receipt struct {
		principal
		StandingGrant string `json:"standingGrant"`
	}
	status, err := identity.readGrant(ctx, auth, operation, &receipt, identitySessionDocument)
	if err != nil {
		return principal{}, "", http.StatusServiceUnavailable
	}
	if status != http.StatusOK {
		return principal{}, "", status
	}
	if !validActorID(receipt.ActorID) || receipt.Role != "merchant" || !receipt.Expires.After(time.Now()) ||
		!validOwnerGrant("Bearer "+receipt.StandingGrant) || "Bearer "+receipt.StandingGrant == auth {
		return principal{}, "", http.StatusServiceUnavailable
	}
	return receipt.principal, "Bearer " + receipt.StandingGrant, http.StatusOK
}

// A Finance browser grant must prove current explicit permission and a
// distinct DSH read capability. Native Finance keeps its existing checks.
func (identity identityReader) financeAgreement(ctx context.Context, auth string, operation agreementOperation) (principal, string, int) {
	if operation != financeReview && operation != financeProposal && operation != financeDecision {
		return principal{}, "", http.StatusUnauthorized
	}
	if !validOwnerGrant(auth) {
		actor, status := identity.finance(ctx, auth)
		return actor, auth, status
	}
	var receipt struct {
		principal
		Permission    string `json:"permission"`
		StandingGrant string `json:"standingGrant"`
	}
	status, err := identity.readGrant(ctx, auth, string(operation), &receipt, identityFinanceDocument)
	if err != nil {
		return principal{}, "", http.StatusServiceUnavailable
	}
	if status != http.StatusOK {
		return principal{}, "", status
	}
	if !validActorID(receipt.ActorID) || receipt.Role != "operator" || receipt.Permission != "finance" || !receipt.Expires.After(time.Now()) ||
		!validOwnerGrant("Bearer "+receipt.StandingGrant) || "Bearer "+receipt.StandingGrant == auth {
		return principal{}, "", http.StatusServiceUnavailable
	}
	return receipt.principal, "Bearer " + receipt.StandingGrant, http.StatusOK
}
