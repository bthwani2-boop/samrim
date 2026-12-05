package wallet

import (
	"errors"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
)

// Only explicitly configured isolated loopback browser origins are admitted.
// This transport does not establish a browser session or issue credentials.
type browserOriginRole string

const (
	browserLegacy   browserOriginRole = "legacy"
	browserCustomer browserOriginRole = "customer"
	browserCaptain  browserOriginRole = "captain"
	browserMerchant browserOriginRole = "merchant"
	browserOperator browserOriginRole = "operator"
)

// Preserve the exact original Operator relying-party origin. Its direct
// financial operations are no longer part of the legacy browser transition.
func classifyBrowserOrigin(u *url.URL) browserOriginRole {
	switch u.Hostname() {
	case "localhost":
		if u.Port() == "13000" {
			return browserOperator
		}
		return browserLegacy
	case "127.0.0.1":
		return browserLegacy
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

func parseBrowserOrigins(raw string) (map[string]browserOriginRole, error) {
	origins := make(map[string]browserOriginRole)
	if raw == "" {
		return origins, nil
	}
	for _, origin := range strings.Split(raw, ",") {
		u, err := url.Parse(origin)
		if err != nil || u.Scheme != "http" || u.User != nil || u.Path != "" ||
			u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawFragment != "" ||
			u.Opaque != "" {
			return nil, errors.New("WLT browser origin rejected")
		}
		role := classifyBrowserOrigin(u)
		port, err := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || port == 0 || port == 80 || role == "" || origin != "http://"+u.Hostname()+":"+strconv.FormatUint(port, 10) || origins[origin] != "" {
			return nil, errors.New("WLT browser origin rejected")
		}
		origins[origin] = role
	}
	return origins, nil
}

// Native route registration is the only source of admitted methods.
func mountedMethod(mux *http.ServeMux, r *http.Request, method string) bool {
	if method != http.MethodGet && method != http.MethodPost {
		return false
	}
	probe := r.Clone(r.Context())
	probe.Method = method
	_, pattern := mux.Handler(probe)
	return strings.HasPrefix(pattern, method+" ")
}

func admittedBrowserOperation(mux *http.ServeMux, r *http.Request, role browserOriginRole, method string) bool {
	// Legacy development origins retain their existing transition behavior.
	// Direct owner origins admit only exact role-scoped operations.
	if role == browserLegacy {
		return true
	}

	probe := r.Clone(r.Context())
	probe.Method = method
	_, pattern := mux.Handler(probe)
	switch role {
	case browserMerchant:
		return pattern == "GET /v1/merchants/stores/{storeID}/commercial-agreement" ||
			pattern == "POST /v1/merchants/stores/{storeID}/commercial-agreement/decisions"
	case browserCustomer:
		return pattern == "GET /v1/wallets/me" || pattern == "GET /v1/wallets/me/transactions" ||
			pattern == "GET /v1/wallets/me/order-payment-allocations/{checkoutID}"
	case browserCaptain:
		return pattern == "GET /v1/captains/me/personal-funding" || pattern == "GET /v1/captains/me/personal-funding/transactions"
	case browserOperator:
		return pattern == "GET /v1/operators/stores/{storeID}/commercial-agreement" ||
			pattern == "POST /v1/operators/stores/{storeID}/commercial-agreement/proposals" ||
			pattern == "POST /v1/operators/stores/{storeID}/commercial-agreement/decisions"
	default:
		return false
	}
}

const browserVary = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"

func admittedPreflight(r *http.Request, mux *http.ServeMux) (string, bool) {
	methods := r.Header.Values("Access-Control-Request-Method")
	if len(methods) != 1 || !mountedMethod(mux, r, methods[0]) ||
		len(r.Header.Values("Authorization")) != 0 || !admitWalletRead(r, methods[0] == http.MethodGet) {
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
func walletTransport(mux *http.ServeMux, origins map[string]browserOriginRole) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Vary", browserVary)
		if r.URL.RawPath != "" || path.Clean(r.URL.Path) != r.URL.Path {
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
				method, ok := admittedPreflight(r, mux)
				if !ok || !admittedBrowserOperation(mux, r, role, method) {
					failure(w, http.StatusForbidden, "FORBIDDEN")
					return
				}
				w.Header().Set("Access-Control-Allow-Origin", source[0])
				w.Header().Set("Access-Control-Allow-Methods", method)
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Cache-Control, Content-Type")
				w.Header().Set("Cache-Control", "no-store")
				w.WriteHeader(http.StatusNoContent)
				return
			}
			if !mountedMethod(mux, r, r.Method) || !admittedBrowserOperation(mux, r, role, r.Method) {
				failure(w, http.StatusForbidden, "FORBIDDEN")
				return
			}
			w.Header().Set("Access-Control-Allow-Origin", source[0])
			w.Header().Set("Access-Control-Expose-Headers", "WWW-Authenticate")
			if role != browserLegacy {
				values := r.Header.Values("Authorization")
				if len(values) != 1 || !validOwnerGrant(values[0]) {
					failure(w, http.StatusUnauthorized, "UNAUTHORIZED")
					return
				}
			}
		} else if preflightFields || (len(site) == 1 && strings.EqualFold(site[0], "cross-site")) {
			failure(w, http.StatusForbidden, "FORBIDDEN")
			return
		}
		// Retain the established JSON method rejection for native clients.
		if !mountedMethod(mux, r, r.Method) {
			for _, method := range []string{http.MethodGet, http.MethodPost} {
				if mountedMethod(mux, r, method) {
					w.Header().Set("Allow", method)
					failure(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
					return
				}
			}
		}
		mux.ServeHTTP(w, r)
	})
}
