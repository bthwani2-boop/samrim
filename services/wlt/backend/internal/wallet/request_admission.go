package wallet

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"github.com/bthwani2-boop/samrim/services/wlt/backend/internal/financialdomain"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
)

// Admit the native route path without repairing or redirecting the target.
func canonicalWalletPath(r *http.Request) bool {
	return r != nil && r.URL != nil && r.URL.RawPath == "" && strings.HasPrefix(r.URL.Path, "/") && path.Clean(r.URL.Path) == r.URL.Path
}

func admitsWalletEnvelope(r *http.Request) bool {
	return canonicalWalletPath(r) && r.Context().Err() == nil &&
		!r.URL.ForceQuery && r.URL.Fragment == "" &&
		len(r.Header.Values("Content-Encoding")) == 0 &&
		len(r.Header.Values("Trailer")) == 0 && len(r.Trailer) == 0
}

func admitsEmptyWalletRepresentation(r *http.Request) bool {
	return admitsWalletEnvelope(r) && r.ContentLength == 0 &&
		len(r.TransferEncoding) == 0 && len(r.Header.Values("Content-Type")) == 0
}

// Admit the complete bodyless representation before and after EOF.
func admitWalletRead(r *http.Request) bool {
	if !admitsEmptyWalletRepresentation(r) {
		return false
	}
	if r.Body != nil {
		var probe [1]byte
		if n, err := io.ReadFull(r.Body, probe[:]); n != 0 || err != io.EOF {
			return false
		}
	}
	return admitsEmptyWalletRepresentation(r)
}

// Commands and reads share the same ingress lifetime and representation owner.
// Capture the declared length before reading and re-admit after EOF. The
// native HTTP server owns transfer framing; domain owners decode their own
// fields and retain their independent authentication and financial checks.
func admitsWalletJSONCommand(r *http.Request, limit int64) bool {
	return limit > 0 && admitsWalletEnvelope(r) && r.URL.RawQuery == "" &&
		admitsJSONMedia(r.Header.Values("Content-Type")) && r.Body != nil &&
		r.ContentLength >= -1 && r.ContentLength != 0 && r.ContentLength <= limit &&
		(len(r.TransferEncoding) == 0 || (len(r.TransferEncoding) == 1 && r.TransferEncoding[0] == "chunked" && r.ContentLength == -1))
}

func decodeWalletJSONCommand(ctx context.Context, w http.ResponseWriter, r *http.Request, limit int64, input any) bool {
	if ctx.Err() != nil || !admitsWalletJSONCommand(r, limit) {
		return false
	}
	length, transfers := r.ContentLength, len(r.TransferEncoding)
	media := r.Header.Get("Content-Type")
	current := func() bool {
		return ctx.Err() == nil && admitsWalletJSONCommand(r, limit) &&
			r.ContentLength == length && len(r.TransferEncoding) == transfers &&
			r.Header.Get("Content-Type") == media
	}
	ceiling := limit
	if length >= 0 {
		ceiling = length
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, ceiling))
	if err != nil || len(body) == 0 || (length >= 0 && int64(len(body)) != length) || !current() {
		return false
	}
	trimmed := bytes.Trim(body, " \t\r\n")
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	return json.Unmarshal(body, input, json.RejectUnknownMembers(true)) == nil && current()
}

// Both isolated peer and browser configurations use the same exact HTTP
// origin syntax. Native ports include explicit 80; browser roles separately
// reject 80 because the browser origin serialization omits default ports.
func parseWalletHTTPOrigin(origin string) (*url.URL, bool) {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Path != "" ||
		u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		u.RawFragment != "" || u.Opaque != "" || u.Hostname() == "" {
		return nil, false
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	if err != nil || port == 0 ||
		origin != "http://"+u.Hostname()+":"+strconv.FormatUint(port, 10) {
		return nil, false
	}
	return u, true
}

func validLoopbackOwnerOrigin(origin string) bool {
	u, valid := parseWalletHTTPOrigin(origin)
	return valid && u.Hostname() == "127.0.0.1"
}

// Only explicitly configured isolated loopback browser origins are admitted.
// This transport does not establish a browser session or issue credentials.
type browserOriginRole string

const (
	browserCustomer browserOriginRole = "customer"
	browserCaptain  browserOriginRole = "captain"
	browserMerchant browserOriginRole = "merchant"
	browserOperator browserOriginRole = "operator"
)

// Preserve the exact original Operator relying-party origin. All other
// admitted browser hosts belong to the isolated actor applications.
func classifyBrowserOrigin(u *url.URL) browserOriginRole {
	switch u.Hostname() {
	case "localhost":
		if u.Port() == "13000" {
			return browserOperator
		}
		return ""
	case "customer.bthwani.localhost":
		return browserCustomer
	case "captain.bthwani.localhost":
		return browserCaptain
	case "merchant.bthwani.localhost":
		return browserMerchant
	default:
		return ""
	}
}

// parseBrowserOrigins admits at most one explicit origin per browser role.
// Identity issues one browser session scope per role; WLT cannot expand it
// into additional role-equivalent application origins.
func parseBrowserOrigins(raw string) (map[string]browserOriginRole, error) {
	origins := make(map[string]browserOriginRole)
	if raw == "" {
		return origins, nil
	}
	roles := make(map[browserOriginRole]bool)
	for _, origin := range strings.Split(raw, ",") {
		u, valid := parseWalletHTTPOrigin(origin)
		if !valid || u.Port() == "80" {
			return nil, errors.New("WLT browser origin rejected")
		}
		role := classifyBrowserOrigin(u)
		if role == "" || roles[role] {
			return nil, errors.New("WLT browser origin rejected")
		}
		roles[role] = true
		origins[origin] = role
	}
	return origins, nil
}

// walletTarget owns the target representation of a registered operation.
// A history cursor cannot select another actor; all other operations reject
// query input. Dynamic resource values come from native ServeMux matching.
type walletTarget uint8

const (
	walletTargetPlain walletTarget = iota + 1
	walletTargetHistory
	walletTargetStore
	walletTargetCheckout
	walletTargetAssignment
	walletTargetBeneficiary
)

func (target walletTarget) admit(r *http.Request) (*historyCursor, bool) {
	if r.URL.ForceQuery || r.URL.Fragment != "" {
		return nil, false
	}
	switch target {
	case walletTargetHistory:
		cursor, err := parseHistoryCursor(r.URL.RawQuery)
		return cursor, err == nil
	case walletTargetPlain:
	case walletTargetStore:
		if !financialdomain.ValidStoreID(r.PathValue("storeID")) {
			return nil, false
		}
	case walletTargetCheckout:
		if !financialdomain.ValidID(r.PathValue("checkoutID")) {
			return nil, false
		}
	case walletTargetAssignment:
		if !financialdomain.ValidID(r.PathValue("assignmentID")) {
			return nil, false
		}
	case walletTargetBeneficiary:
		role := r.PathValue("beneficiaryRole")
		if (role != "merchant" && role != "captain") || !validActorID(r.PathValue("actorId")) {
			return nil, false
		}
	default:
		return nil, false
	}
	return nil, r.URL.RawQuery == ""
}

type walletOperationHandler func(http.ResponseWriter, *http.Request, *historyCursor)

// Only walletTransport can establish this request-local preflight evidence.
// It is never accepted from a client header or used as owner authority.
type walletPreflightKey struct{}

// walletRoutes keeps role metadata and target admission at native registration.
// ServeMux alone matches and dispatches, including the preflight target probe.
type walletRoutes struct {
	*http.ServeMux
	browserRoles map[string]browserOriginRole
}

func newWalletRoutes() *walletRoutes {
	return &walletRoutes{ServeMux: http.NewServeMux(), browserRoles: make(map[string]browserOriginRole)}
}

func (routes *walletRoutes) mountBrowser(pattern string, role browserOriginRole, target walletTarget, handler walletOperationHandler) {
	routes.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
		origin, preflight := r.Context().Value(walletPreflightKey{}).(string)
		cursor, valid := target.admit(r)
		if preflight {
			if !valid {
				failure(w, http.StatusForbidden, "FORBIDDEN")
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Methods", r.Method)
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Cache-Control, Content-Type")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if !valid {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		handler(w, r, cursor)
	})
	routes.browserRoles[pattern] = role
}

// Native route registration is the only source of admitted methods.
// A GET pattern implicitly matches HEAD in ServeMux, but not in this contract.
func mountedPattern(mux *http.ServeMux, r *http.Request, method string) string {
	if method != http.MethodGet && method != http.MethodPost {
		return ""
	}
	probe := r.Clone(r.Context())
	probe.Method = method
	_, pattern := mux.Handler(probe)
	if !strings.HasPrefix(pattern, method+" ") {
		return ""
	}
	return pattern
}

const browserVary = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"

func admittedPreflight(r *http.Request) (string, bool) {
	methods := r.Header.Values("Access-Control-Request-Method")
	if len(methods) != 1 ||
		len(r.Header.Values("Authorization")) != 0 || !admitWalletRead(r) {
		return "", false
	}
	seen := map[string]bool{}
	for _, value := range r.Header.Values("Access-Control-Request-Headers") {
		for _, part := range strings.Split(value, ",") {
			header := strings.ToLower(strings.Trim(part, " \t"))
			if seen[header] || (header != "authorization" && header != "cache-control" && header != "content-type") {
				return "", false
			}
			seen[header] = true
		}
	}
	return methods[0], true
}

// One canonical wire boundary; no request forwarding, financial authority,
// credential issuance or cookie-based browser admission is introduced.
func walletTransport(mux *walletRoutes, origins map[string]browserOriginRole) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Vary", browserVary)
		if !canonicalWalletPath(r) {
			failure(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		source := r.Header.Values("Origin")
		site := r.Header.Values("Sec-Fetch-Site")
		preflightFields := len(r.Header.Values("Access-Control-Request-Method")) != 0 ||
			len(r.Header.Values("Access-Control-Request-Headers")) != 0
		if len(site) > 1 || len(r.Header.Values("Cookie")) != 0 ||
			len(r.Header.Values("Access-Control-Request-Private-Network")) != 0 ||
			(r.Method != http.MethodOptions && preflightFields) {
			failure(w, http.StatusForbidden, "FORBIDDEN")
			return
		}
		if len(source) != 0 {
			if len(source) != 1 || origins[source[0]] == "" || !strings.HasPrefix(r.URL.Path, "/v1/") {
				failure(w, http.StatusForbidden, "FORBIDDEN")
				return
			}
			role := origins[source[0]]
			if r.Method == http.MethodOptions {
				method, ok := admittedPreflight(r)
				if !ok || mux.browserRoles[mountedPattern(mux.ServeMux, r, method)] != role {
					failure(w, http.StatusForbidden, "FORBIDDEN")
					return
				}
				// Use the original registered operation to resolve path values and
				// admit the exact target. Its preflight branch terminates before
				// any authentication, owner read or financial effect.
				probe := r.Clone(context.WithValue(r.Context(), walletPreflightKey{}, source[0]))
				probe.Method = method
				mux.ServeHTTP(w, probe)
				return
			}
			if mux.browserRoles[mountedPattern(mux.ServeMux, r, r.Method)] != role {
				failure(w, http.StatusForbidden, "FORBIDDEN")
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", source[0])
			w.Header().Set("Access-Control-Expose-Headers", "WWW-Authenticate")
			values := r.Header.Values("Authorization")
			if len(values) != 1 || !validOwnerGrant(values[0]) {
				failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
				return
			}
		} else if preflightFields || (len(site) == 1 && strings.EqualFold(site[0], "cross-site")) {
			failure(w, http.StatusForbidden, "FORBIDDEN")
			return
		}
		// Retain the established JSON method rejection for native clients.
		if mountedPattern(mux.ServeMux, r, r.Method) == "" {
			for _, method := range []string{http.MethodGet, http.MethodPost} {
				if mountedPattern(mux.ServeMux, r, method) != "" {
					w.Header().Set("Allow", method)
					failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
					return
				}
			}
		}
		mux.ServeHTTP(w, r)
	})
}
