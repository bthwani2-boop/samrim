package session

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
)

const (
	BrowserBootstrapOptionsPath = "/v1/browser/operators/passkey/bootstrap/options"
	BrowserBootstrapFinishPath  = "/v1/browser/operators/passkey/bootstrap"
	BrowserRecoveryOptionsPath  = "/v1/browser/operators/passkey/recovery/options"
	BrowserRecoveryFinishPath   = "/v1/browser/operators/passkey/recovery"
	BrowserPhoneVerifyPath      = "/v1/browser/sessions/phone-verification"
	BrowserPasskeyOptionsPath   = "/v1/browser/sessions/passkey/options"
	BrowserPasskeyFinishPath    = "/v1/browser/sessions/passkey"
	BrowserSessionPath          = "/v1/browser/sessions/current"
	BrowserOperatorAccessPath   = "/v1/browser/operators/me/access"
	BrowserRefreshPath          = "/v1/browser/sessions/refresh"
)

type BrowserOperatorEnrollment struct{ Bootstrap, Recovery bool }

type browserSessionHTTP struct {
	enrollment      BrowserOperatorEnrollment
	owner           *PostgresReader
	passkey         *OperatorPasskeyAuth
	phone           *customerPhoneHandler
	captain         *CaptainAdmission
	host            string
	scopes          map[string]browserSessionScope
	ownerGrants     ownerGrantCodec
	permissionAdmin bool
}

// Register only on the isolated browser-facing owner listener. The original
// native proof handler and persistent owner remain the only credential writers.
func NewBrowserSessionHandler(phone http.Handler, captain *CaptainAdmission, passkey *OperatorPasskeyAuth, ownerOrigin string, permissionAdmin bool, enrollment BrowserOperatorEnrollment) (http.Handler, error) {
	if !isolatedBrowserOrigin(ownerOrigin, "identity.bthwani.localhost") {
		return nil, errors.New("browser session requires an isolated Identity host")
	}
	h := &browserSessionHTTP{enrollment: enrollment, permissionAdmin: permissionAdmin, captain: captain, passkey: passkey, host: strings.TrimPrefix(ownerOrigin, "http://"), scopes: make(map[string]browserSessionScope)}
	if phone != nil {
		original, ok := phone.(*customerPhoneHandler)
		if !ok || original == nil || original.owner == nil {
			return nil, errors.New("invalid browser phone owner")
		}
		h.phone, h.owner = original, original.owner
		roles := make(map[string]bool)
		for origin := range original.browserOrigins {
			for _, role := range []string{"customer", "merchant", "captain"} {
				if !isolatedBrowserOrigin(origin, role+".bthwani.localhost") {
					continue
				}
				if roles[role] || (role == "captain" && captain == nil) {
					return nil, errors.New("ambiguous browser role or missing Captain admission owner")
				}
				scope, err := newBrowserSessionScope(origin, ownerOrigin, role)
				if err != nil {
					return nil, err
				}
				h.scopes[origin], roles[role] = scope, true
			}
		}
	}
	if passkey != nil {
		scope, err := newBrowserSessionScope(localOperatorOrigin, ownerOrigin, "operator")
		if err != nil || !passkey.browserScopeAllowed(scope) || passkey.owner == nil ||
			(h.owner != nil && h.owner != passkey.owner) {
			return nil, errors.New("invalid original Operator browser owner")
		}
		h.owner, h.scopes[scope.origin] = passkey.owner, scope
	}
	if (enrollment.Bootstrap || enrollment.Recovery) && passkey == nil {
		return nil, errors.New("Operator enrollment requires its canonical owner")
	}
	if len(h.scopes) == 0 {
		return nil, errors.New("no exact isolated browser session origins")
	}
	grants, err := newOwnerGrantCodec()
	if err != nil {
		return nil, err
	}
	h.ownerGrants = grants
	return h, nil
}

func browserPermissionRoute(path string) (string, string, bool) {
	return permissionRoute(path, "/v1/browser/operators/")
}
func browserOperatorOnly(path string) bool {
	_, _, permission := browserPermissionRoute(path)
	return permission || browserPasskeyPath(path) || browserEnrollmentPath(path) || path == BrowserOperatorAccessPath
}
func browserRequiresFamily(path string) bool {
	_, _, permission := browserPermissionRoute(path)
	return permission || path == BrowserOperatorAccessPath || path == BrowserOwnerGrantPath
}
func browserMethods(path string) string {
	if _, permission, ok := browserPermissionRoute(path); ok {
		if permission == "" {
			return "GET"
		}
		return "PATCH"
	}
	switch path {
	case BrowserPhoneVerifyPath, BrowserPasskeyOptionsPath, BrowserPasskeyFinishPath, BrowserRefreshPath, BrowserOwnerGrantPath, BrowserBootstrapOptionsPath, BrowserBootstrapFinishPath, BrowserRecoveryOptionsPath, BrowserRecoveryFinishPath:
		return "POST"
	case BrowserOperatorAccessPath:
		return "GET"
	case BrowserSessionPath:
		return "GET, DELETE"
	default:
		return ""
	}
}
func browserMethod(path, method string) bool {
	switch browserMethods(path) {
	case "GET, DELETE":
		return method == http.MethodGet || method == http.MethodDelete
	case "GET":
		return method == http.MethodGet
	case "POST":
		return method == http.MethodPost
	case "PATCH":
		return method == http.MethodPatch
	default:
		return false
	}
}
func browserPasskeyPath(path string) bool {
	return path == BrowserPasskeyOptionsPath || path == BrowserPasskeyFinishPath
}
func browserEnrollmentPath(path string) bool {
	switch path {
	case BrowserBootstrapOptionsPath, BrowserBootstrapFinishPath, BrowserRecoveryOptionsPath, BrowserRecoveryFinishPath:
		return true
	default:
		return false
	}
}
func browserJSONPath(path string) bool {
	return browserEnrollmentPath(path) || path == BrowserPhoneVerifyPath || path == BrowserPasskeyFinishPath || browserMethods(path) == "PATCH"
}
func exactBrowserHeader(h http.Header, name, value string) bool {
	v := h.Values(name)
	return len(v) == 1 && v[0] == value
}
func (h *browserSessionHTTP) admit(w http.ResponseWriter, r *http.Request) (browserSessionScope, bool) {
	header := w.Header()
	header.Set("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
	deny := func() (browserSessionScope, bool) {
		phoneError(w, 403, "FORBIDDEN")
		return browserSessionScope{}, false
	}
	origin := r.Header.Values("Origin")
	if len(origin) != 1 || r.Host != h.host || r.TLS != nil ||
		r.URL.RawPath != "" || !admitsRequestEnvelope(r) || browserMethods(r.URL.Path) == "" {
		return deny()
	}
	scope, allowed := h.scopes[origin[0]]
	if !allowed || (scope.role == "operator" && r.URL.Path == BrowserPhoneVerifyPath) ||
		(scope.role != "operator" && browserOperatorOnly(r.URL.Path)) {
		return deny()
	}
	if r.URL.Path != BrowserOwnerGrantPath && len(r.Header.Values(ownerOperationHeader)) != 0 {
		return deny()
	}
	for _, name := range []string{"Authorization", "Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Actor-ID", "X-Role", "X-Operator-Role", "Access-Control-Request-Private-Network", "Sec-Fetch-User"} {
		if len(r.Header.Values(name)) != 0 {
			return deny()
		}
	}
	site := "same-site"
	if scope.role == "operator" {
		site = "cross-site"
	}
	if !exactBrowserHeader(r.Header, "Sec-Fetch-Site", site) ||
		!exactBrowserHeader(r.Header, "Sec-Fetch-Mode", "cors") ||
		!exactBrowserHeader(r.Header, "Sec-Fetch-Dest", "empty") {
		return deny()
	}
	requested := r.Header.Values("Access-Control-Request-Method")
	fields := r.Header.Values("Access-Control-Request-Headers")
	cors := func() {
		header.Set("Access-Control-Allow-Origin", scope.origin)
		header.Set("Access-Control-Allow-Credentials", "true")
	}
	if r.Method == http.MethodOptions {
		if len(requested) != 1 || !browserMethod(r.URL.Path, requested[0]) ||
			len(fields) != 1 || len(r.Header.Values("Cookie")) != 0 ||
			len(r.Header.Values("X-Bthwani-Session")) != 0 ||
			len(r.Header.Values("X-Session-Context")) != 0 || !admitEmptyRequest(r) {
			return deny()
		}
		seen := make(map[string]bool)
		for _, part := range strings.Split(fields[0], ",") {
			name := strings.ToLower(strings.Trim(part, " \t"))
			if seen[name] || (name != "x-bthwani-session" && name != "cache-control" &&
				!(name == "content-type" && browserJSONPath(r.URL.Path)) &&
				!(name == "x-bthwani-owner-operation" && r.URL.Path == BrowserOwnerGrantPath) &&
				!(name == "x-session-context" && (r.URL.Path == BrowserRefreshPath || browserRequiresFamily(r.URL.Path) || requested[0] == http.MethodDelete))) {
				return deny()
			}
			seen[name] = true
		}
		if !seen["x-bthwani-session"] || (browserJSONPath(r.URL.Path) && !seen["content-type"]) || (r.URL.Path == BrowserOwnerGrantPath && !seen["x-bthwani-owner-operation"]) || (browserRequiresFamily(r.URL.Path) && !seen["x-session-context"]) {
			return deny()
		}
		cors()
		header.Set("Access-Control-Allow-Methods", requested[0])
		header.Set("Access-Control-Allow-Headers", "X-Bthwani-Session, Cache-Control, Content-Type, X-Session-Context")
		if r.URL.Path == BrowserOwnerGrantPath {
			header.Set("Access-Control-Allow-Headers", header.Get("Access-Control-Allow-Headers")+", "+ownerOperationHeader)
		}
		w.WriteHeader(http.StatusNoContent)
		return browserSessionScope{}, false
	}
	if len(requested)+len(fields) != 0 || !exactBrowserHeader(r.Header, "X-Bthwani-Session", "1") {
		return deny()
	}
	cors()
	header.Set("Allow", browserMethods(r.URL.Path))
	if !browserMethod(r.URL.Path, r.Method) {
		phoneError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
		return browserSessionScope{}, false
	}
	return scope, true
}

func (s browserSessionScope) cookieName(purpose string) string {
	return "__Host-bthwani-" + s.role + "-" + purpose
}

func (s browserSessionScope) readCookies(r *http.Request) (browserSessionCredentials, error) {
	headers := r.Header.Values("Cookie")
	if len(headers) == 0 {
		return browserSessionCredentials{}, nil
	}
	if len(headers) != 1 || len(headers[0]) > 8192 {
		return browserSessionCredentials{}, ErrUnauthorized
	}
	values := map[string]string{}
	for _, part := range strings.Split(headers[0], ";") {
		name, value, ok := strings.Cut(strings.Trim(part, " \t"), "=")
		if name != s.cookieName(browserAccessPurpose) && name != s.cookieName(browserRefreshPurpose) {
			continue
		}
		if _, duplicate := values[name]; duplicate || !ok || value == "" {
			return browserSessionCredentials{}, ErrUnauthorized
		}
		values[name] = value
	}
	return s.credentials(values[s.cookieName(browserAccessPurpose)], values[s.cookieName(browserRefreshPurpose)])
}
func (s browserSessionScope) setCookies(w http.ResponseWriter, rotation PersistentRotation) {
	for _, part := range []struct {
		purpose, value string
		expiry         time.Time
	}{
		{browserAccessPurpose, rotation.AccessToken, rotation.SessionExpiresAt},
		{browserRefreshPurpose, rotation.RefreshToken, rotation.RefreshExpiresAt},
	} {
		seconds := int(time.Until(part.expiry) / time.Second)
		if part.value == "" || seconds <= 0 {
			seconds = -1
			part.value = ""
		}
		cookie := &http.Cookie{Name: s.cookieName(part.purpose), Value: part.value, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode, MaxAge: seconds}
		if s.role == "operator" {
			cookie.SameSite = http.SameSiteNoneMode
			cookie.Partitioned = true
		}
		http.SetCookie(w, cookie)
	}
}

type browserState struct {
	Enabled         bool       `json:"enabled"`
	Session         *Principal `json:"session"`
	RenewalRequired bool       `json:"renewalRequired"`
	FamilyID        *string    `json:"familyId"`
}

var browserFamilyID = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)

func parseBrowserContext(values []string) (*SessionContext, string, bool) {
	if len(values) == 0 {
		return nil, "", true
	}
	if len(values) != 1 || len(values[0]) <= 37 {
		return nil, "", false
	}
	i := len(values[0]) - 37
	if values[0][i] != ':' || !browserFamilyID.MatchString(values[0][i+1:]) {
		return nil, "", false
	}
	expected, ok := parsePersistentContext([]string{values[0][:i]})
	return expected, values[0][i+1:], ok
}

func browserFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrUnauthorized):
		phoneError(w, 401, "UNAUTHORIZED")
	case errors.Is(err, ErrPersistentContextChanged):
		phoneError(w, 409, "SESSION_CONTEXT_CHANGED")
	case errors.Is(err, ErrRecentRefreshConflict), errors.Is(err, ErrPersistenceExists):
		phoneError(w, 409, "CONFLICT")
	case errors.Is(err, ErrVerificationRequired):
		phoneError(w, 403, "VERIFICATION_REQUIRED")
	case errors.Is(err, ErrMerchantNotActive):
		phoneError(w, 403, "MERCHANT_NOT_ACTIVE")
	case errors.Is(err, ErrCaptainStandingNotApproved):
		phoneError(w, 403, "CAPTAIN_NOT_APPROVED")
	case errors.Is(err, ErrCaptainRoleNotActive):
		phoneError(w, 403, "CAPTAIN_NOT_ACTIVE")
	case errors.Is(err, ErrForbidden):
		phoneError(w, 403, "FORBIDDEN")
	default:
		phoneError(w, 503, "OWNER_UNAVAILABLE")
	}
}

func browserPermissionFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, ErrOperatorAdminInvalid):
		phoneError(w, 400, "INVALID_REQUEST")
	case errors.Is(err, ErrOperatorAdminForbidden):
		phoneError(w, 403, "FORBIDDEN")
	case errors.Is(err, ErrOperatorAdminTargetNotFound):
		phoneError(w, 404, "NOT_FOUND")
	case errors.Is(err, ErrOperatorAdminConflict):
		phoneError(w, 409, "CONFLICT")
	default:
		browserFailure(w, err)
	}
}

func (h *browserSessionHTTP) deliver(w http.ResponseWriter, ctx context.Context, scope browserSessionScope, rotation PersistentRotation) {
	credentials, err := scope.credentials(rotation.AccessToken, rotation.RefreshToken)
	if err == nil && credentials.access != nil && credentials.refresh != nil {
		principal, familyID, err := h.owner.observeBrowserSession(ctx, scope, credentials)
		if err == nil && ctx.Err() == nil && time.Until(rotation.SessionExpiresAt) > time.Second &&
			time.Until(rotation.RefreshExpiresAt) > time.Second {
			scope.setCookies(w, rotation)
			respond(w, http.StatusOK, browserState{true, &principal, false, &familyID})
			return
		}
	}
	// No cookie has been delivered. Compensate only this exact family.
	if credentials.refresh != nil {
		cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = h.owner.retireBrowserSession(cleanup, scope, credentials, nil, "")
	}
	phoneError(w, 503, "OWNER_UNAVAILABLE")
}

func (h *browserSessionHTTP) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == OwnerGrantReadPath {
		h.resolveOwnerGrant(w, r)
		return
	}
	noStore(w)
	scope, admitted := h.admit(w, r)
	if !admitted {
		return
	}
	credentials, err := scope.readCookies(r)
	if err != nil {
		phoneError(w, 400, "INVALID_REQUEST")
		return
	}
	contextValues := r.Header.Values("X-Session-Context")
	if len(contextValues) != 0 && r.URL.Path != BrowserRefreshPath && !browserRequiresFamily(r.URL.Path) && r.Method != http.MethodDelete {
		phoneError(w, 400, "INVALID_REQUEST")
		return
	}
	expected, expectedFamily, valid := parseBrowserContext(contextValues)
	if !valid || (expected != nil && expected.Role != scope.role) {
		phoneError(w, 400, "INVALID_REQUEST")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	owner := h.owner
	if target, permission, ok := browserPermissionRoute(r.URL.Path); ok {
		authority, err := scopedOperatorPermissionAuthority(scope, credentials, expected, expectedFamily)
		if err != nil {
			browserPermissionFailure(w, err)
			return
		}
		if permission == "" {
			if !admitEmptyRequest(r) {
				phoneError(w, 400, "INVALID_REQUEST")
				return
			}
			result, err := owner.reviewOperatorPermissions(ctx, authority, target, h.permissionAdmin)
			if err != nil {
				browserPermissionFailure(w, err)
				return
			}
			respond(w, http.StatusOK, result)
			return
		}
		if !h.permissionAdmin {
			phoneError(w, 403, "FORBIDDEN")
			return
		}
		raw, ok := readJSONRequest(w, r, 8192)
		if !ok {
			phoneError(w, 400, "INVALID_REQUEST")
			return
		}
		command, err := decodeOperatorPermissionPayload(raw, target, permission)
		if err != nil {
			browserPermissionFailure(w, err)
			return
		}
		result, err := owner.manageOperatorPermission(ctx, authority, command)
		if err != nil {
			browserPermissionFailure(w, err)
			return
		}
		respond(w, http.StatusOK, result)
		return
	}
	if browserEnrollmentPath(r.URL.Path) {
		recovery := r.URL.Path == BrowserRecoveryOptionsPath || r.URL.Path == BrowserRecoveryFinishPath
		if (recovery && !h.enrollment.Recovery) || (!recovery && !h.enrollment.Bootstrap) {
			phoneError(w, 503, "OWNER_UNAVAILABLE")
			return
		}
	}
	if r.URL.Path == BrowserPhoneVerifyPath || browserPasskeyPath(r.URL.Path) || browserEnrollmentPath(r.URL.Path) {
		if credentials.refresh != nil {
			phoneError(w, 409, "SIGN_OUT_REQUIRED")
			return
		}
		if credentials.access != nil {
			_, _, err := owner.observeBrowserSession(ctx, scope, credentials)
			if err == nil {
				phoneError(w, 409, "SIGN_OUT_REQUIRED")
				return
			}
			if !errors.Is(err, ErrUnauthorized) {
				browserFailure(w, err)
				return
			}
		}
		if browserEnrollmentPath(r.URL.Path) {
			start := r.URL.Path == BrowserBootstrapOptionsPath || r.URL.Path == BrowserRecoveryOptionsPath
			recovery := r.URL.Path == BrowserRecoveryOptionsPath || r.URL.Path == BrowserRecoveryFinishPath
			serveOperatorEnrollment(w, r, h.passkey, start, recovery)
			return
		}
		if browserPasskeyPath(r.URL.Path) {
			if r.URL.Path == BrowserPasskeyOptionsPath {
				if !admitEmptyRequest(r) {
					phoneError(w, 400, "INVALID_REQUEST")
					return
				}
				options, err := h.passkey.begin(ctx, &scope)
				if err != nil {
					browserFailure(w, err)
					return
				}
				respond(w, http.StatusOK, options)
				return
			}
			ceremonyID, credential, ok := readOperatorAssertion(w, r)
			if !ok {
				phoneError(w, 400, "INVALID_REQUEST")
				return
			}
			rotation, err := h.passkey.finishBrowser(ctx, scope, ceremonyID, credential)
			if err != nil {
				browserFailure(w, err)
				return
			}
			h.deliver(w, ctx, scope, rotation)
			return
		}
		raw, ok := readJSONRequest(w, r, 512)
		if !ok {
			phoneError(w, 400, "INVALID_REQUEST")
			return
		}
		proof, ok := parsePhoneProof(raw)
		if !ok {
			phoneError(w, 400, "INVALID_REQUEST")
			return
		}
		rotation, err := h.phone.browserLogin(ctx, scope, proof, h.captain)
		if err != nil {
			browserFailure(w, err)
			return
		}
		h.deliver(w, ctx, scope, rotation)
		return
	}
	if !admitEmptyRequest(r) {
		phoneError(w, 400, "INVALID_REQUEST")
		return
	}
	switch {
	case r.URL.Path == BrowserOwnerGrantPath:
		operation, ok := ownerOperationFrom(r.Header)
		if !ok {
			phoneError(w, 400, "INVALID_REQUEST")
			return
		}
		h.issueOwnerGrant(w, ctx, scope, credentials, expected, expectedFamily, operation)
	case r.URL.Path == BrowserOperatorAccessPath:
		if expected == nil {
			phoneError(w, 400, "INVALID_REQUEST")
			return
		}
		result, err := owner.readBrowserOperatorAccess(ctx, scope, credentials, expected, expectedFamily)
		if err != nil {
			browserFailure(w, err)
			return
		}
		respond(w, http.StatusOK, result)
	case r.Method == http.MethodGet:
		p, familyID, err := owner.observeBrowserSession(ctx, scope, credentials)
		if errors.Is(err, ErrUnauthorized) {
			respond(w, 200, browserState{true, nil, credentials.refresh != nil, nil})
			return
		}
		if err != nil {
			browserFailure(w, err)
			return
		}
		respond(w, 200, browserState{true, &p, credentials.refresh != nil && time.Until(p.ExpiresAt) <= 120*time.Second, &familyID})
	case r.URL.Path == BrowserRefreshPath:
		if credentials.refresh == nil {
			phoneError(w, 401, "UNAUTHORIZED")
			return
		}
		rotation, err := owner.renewBrowserSession(ctx, scope, credentials, expected, expectedFamily)
		if errors.Is(err, ErrUnauthorized) {
			// A denied refresh must not discard a still-current access credential.
			if !h.deniedAccess(w, ctx, scope, credentials) {
				return
			}
			scope.setCookies(w, PersistentRotation{})
			phoneError(w, 401, "UNAUTHORIZED")
			return
		}
		if err != nil {
			browserFailure(w, err)
			return
		}
		h.deliver(w, ctx, scope, rotation)
	default:
		if credentials.access == nil && credentials.refresh == nil {
			phoneError(w, 401, "UNAUTHORIZED")
			return
		}
		if expected == nil {
			// Explicit installed-family recovery, never an alternative to
			// ordinary logout of a live observed actor.
			if credentials.refresh == nil {
				phoneError(w, 400, "INVALID_REQUEST")
				return
			}
			if credentials.access != nil {
				p, _, e := owner.observeBrowserSession(ctx, scope, browserSessionCredentials{access: credentials.access})
				if e == nil && validPrincipal(p) {
					phoneError(w, 409, "SESSION_CONTEXT_CHANGED")
					return
				}
				if e != nil && !errors.Is(e, ErrUnauthorized) {
					browserFailure(w, e)
					return
				}
			}
		}
		err := owner.retireBrowserSession(ctx, scope, credentials, expected, expectedFamily)
		if errors.Is(err, ErrUnauthorized) {
			if !h.deniedAccess(w, ctx, scope, credentials) {
				return
			}
		} else if err != nil {
			browserFailure(w, err)
			return
		}
		scope.setCookies(w, PersistentRotation{})
		w.WriteHeader(http.StatusNoContent)
	}
}

// Clear an installed pair only when its access is independently denied.
func (h *browserSessionHTTP) deniedAccess(w http.ResponseWriter, ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials) bool {
	_, _, err := h.owner.observeBrowserSession(ctx, scope, browserSessionCredentials{access: credentials.access})
	if errors.Is(err, ErrUnauthorized) {
		return true
	}
	if err == nil {
		err = ErrPersistentContextChanged
	}
	browserFailure(w, err)
	return false
}
