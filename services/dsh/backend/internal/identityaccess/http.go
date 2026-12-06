// Package identityaccess consumes canonical Identity decisions without owning
// principals, credentials, or permissions.
package identityaccess

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json/v2"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

const (
	identityJSONMediaType = "application/json"
	maxIdentityReplyBytes = 4096
	identityReadTimeout   = 3 * time.Second
	bearerBytes           = 32
)

// IdentitySessionHTTP reads current decisions directly from the Identity owner.
type IdentitySessionHTTP struct {
	endpoint           string
	ownerGrantEndpoint string
	permissionBase     string
	client             *http.Client
}

func NewIdentitySessionHTTP(baseURL string) (*IdentitySessionHTTP, error) {
	root, err := url.Parse(baseURL)
	if err != nil || root.Hostname() == "" || root.User != nil ||
		root.Opaque != "" || root.RawPath != "" || strings.ContainsAny(baseURL, "?#") ||
		(root.Path != "" && root.Path != "/") || strings.HasSuffix(root.Host, ":") {
		return nil, ErrInvalidOrigin
	}
	if port := root.Port(); port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil || number == 0 {
			return nil, ErrInvalidOrigin
		}
	}
	if root.Scheme != "https" &&
		!(root.Scheme == "http" && (root.Hostname() == "127.0.0.1" || root.Hostname() == "localhost")) {
		return nil, ErrInvalidOrigin
	}
	root.Path = "/v1/sessions/current"
	endpoint := root.String()
	root.Path = "/v1/internal/browser/owner-session"
	ownerGrantEndpoint := root.String()
	root.Path = "/v1/operators/me/permissions/"
	return &IdentitySessionHTTP{
		endpoint:           endpoint,
		ownerGrantEndpoint: ownerGrantEndpoint,
		permissionBase:     root.String(),
		client: &http.Client{
			// Owner credentials never transit ambient proxies or redirects.
			Transport: &http.Transport{
				Proxy:                  nil,
				DialContext:            (&net.Dialer{Timeout: identityReadTimeout, KeepAlive: 30 * time.Second}).DialContext,
				TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12},
				TLSHandshakeTimeout:    identityReadTimeout,
				ResponseHeaderTimeout:  identityReadTimeout,
				MaxResponseHeaderBytes: 16384,
				DisableCompression:     true,
				ForceAttemptHTTP2:      true,
				MaxIdleConns:           16,
				MaxIdleConnsPerHost:    4,
				IdleConnTimeout:        90 * time.Second,
			},
			Timeout: identityReadTimeout,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

// ValidActorID checks the actor identifier representation, not its authority.
func ValidActorID(id string) bool {
	return id != "" && len(id) <= 128 && utf8.ValidString(id) &&
		strings.TrimSpace(id) == id && !strings.ContainsFunc(id, unicode.IsControl)
}

// Admission only checks Identity's canonical opaque 256-bit wire format.
// The owner must still verify the live session and each explicit grant.
func validTokenSize(token string, bytes int) bool {
	if len(token) != base64.RawURLEncoding.EncodedLen(bytes) {
		return false
	}
	decoded, err := base64.RawURLEncoding.Strict().DecodeString(token)
	return err == nil && len(decoded) == bytes &&
		base64.RawURLEncoding.EncodeToString(decoded) == token
}

func validBearer(token string) bool { return validTokenSize(token, bearerBytes) }

// Bearer admits exactly one canonical Identity session credential. It does not
// authenticate an actor or grant any authority.
func Bearer(headers http.Header) (string, bool) {
	values := headers.Values("Authorization")
	if len(values) != 1 {
		return "", false
	}
	token, ok := strings.CutPrefix(values[0], "Bearer ")
	if !ok || !validBearer(token) {
		return "", false
	}
	return token, true
}

// The resource owner selects whether a matched operation accepts this credential.
func BrowserOwnerGrant(headers http.Header) (string, bool) {
	values := headers.Values("Authorization")
	if len(values) != 1 {
		return "", false
	}
	token, ok := strings.CutPrefix(values[0], "Bearer ")
	return token, ok && validTokenSize(token, 68)
}

// Zero values of every required member are invalid; no success result can
// be produced from a missing or null member. JSON v2 rejects duplicate names,
// malformed Unicode and unexpected fields.
type sessionReply struct {
	ActorID          string    `json:"actorId"`
	Role             string    `json:"role"`
	SessionExpiresAt time.Time `json:"sessionExpiresAt"`
}

type permissionReply struct {
	ActorID    string `json:"actorId"`
	Permission string `json:"permission"`
}

// The Identity contract is the authority for both successful decisions and
// denials. Admit one complete, uncached, unencoded JSON representation before
// exposing a principal, grant or refusal. HTTP field syntax uses ASCII, not
// Unicode case folding or Unicode whitespace normalization.
func decodeOwnerReply(ctx context.Context, response *http.Response, destination any) error {
	if ctx.Err() != nil || response == nil || response.Body == nil || response.Uncompressed {
		return ErrIdentityUnavailable
	}

	cache := response.Header.Values("Cache-Control")
	if len(cache) != 1 {
		return ErrIdentityUnavailable
	}
	directive := strings.Trim(cache[0], " \t")
	if strings.ContainsFunc(directive, func(r rune) bool { return r < '!' || r > '~' }) ||
		!strings.EqualFold(directive, "no-store") ||
		!jsonwire.MediaType(response.Header.Values("Content-Type")) ||
		len(response.Header.Values("Content-Encoding")) != 0 {
		return ErrIdentityUnavailable
	}

	length := response.ContentLength
	if length < -1 || length == 0 || length > maxIdentityReplyBytes {
		return ErrIdentityUnavailable
	}
	transfer := response.TransferEncoding
	if len(transfer) != 0 && (len(transfer) != 1 || transfer[0] != "chunked" || length != -1) {
		return ErrIdentityUnavailable
	}

	// Native net/http owns message framing. For a declared length, read no
	// more than that representation plus one byte; otherwise use the owner cap.
	ceiling := int64(maxIdentityReplyBytes)
	if length >= 0 {
		ceiling = length
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, ceiling+1))
	if err != nil || len(body) == 0 || int64(len(body)) > ceiling ||
		(length >= 0 && int64(len(body)) != length) || ctx.Err() != nil {
		return ErrIdentityUnavailable
	}

	// EOF publishes trailers. They cannot redefine representation controls or
	// provide a late authentication challenge for either success or denial.
	for _, name := range []string{"Cache-Control", "Content-Type", "Content-Encoding", "WWW-Authenticate"} {
		if _, present := response.Trailer[http.CanonicalHeaderKey(name)]; present {
			return ErrIdentityUnavailable
		}
	}
	if err := json.Unmarshal(body, destination, json.RejectUnknownMembers(true)); err != nil || ctx.Err() != nil {
		return ErrIdentityUnavailable
	}
	return nil
}

func (identity *IdentitySessionHTTP) read(ctx context.Context, endpoint, token string, destination any, permission bool) error {
	return identity.readDecision(ctx, endpoint, token, "", destination, permission)
}

func (identity *IdentitySessionHTTP) readDecision(ctx context.Context, endpoint, token, cartOperation string, destination any, permission bool) error {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return ErrIdentityUnavailable
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Accept", identityJSONMediaType)
	request.Header.Set("Accept-Encoding", "identity")
	request.Header.Set("Cache-Control", "no-store")
	if cartOperation != "" {
		request.Header.Set("X-Bthwani-Owner-Operation", cartOperation)
	}
	response, err := identity.client.Do(request)
	if err != nil {
		return ErrIdentityUnavailable
	}
	defer response.Body.Close()

	if response.StatusCode == http.StatusOK {
		return decodeOwnerReply(ctx, response, destination)
	}
	var code string
	var decision error
	switch response.StatusCode {
	case http.StatusUnauthorized:
		challenges := response.Header.Values("WWW-Authenticate")
		if len(challenges) != 1 || challenges[0] != `Bearer realm="identity"` {
			return ErrIdentityUnavailable
		}
		code, decision = "UNAUTHORIZED", ErrUnauthorized
	case http.StatusForbidden:
		if !permission {
			return ErrIdentityUnavailable
		}
		code, decision = "FORBIDDEN", ErrForbidden
	default:
		return ErrIdentityUnavailable
	}
	var denial struct {
		Error string `json:"error"`
	}
	if err := decodeOwnerReply(ctx, response, &denial); err != nil || denial.Error != code {
		return ErrIdentityUnavailable
	}
	return decision
}

func (identity *IdentitySessionHTTP) ResolveCurrentSession(ctx context.Context, token string) (VerifiedActor, error) {
	if identity == nil || identity.client == nil {
		return VerifiedActor{}, ErrIdentityUnavailable
	}
	if !validBearer(token) {
		return VerifiedActor{}, ErrUnauthorized
	}
	var reply sessionReply
	if err := identity.read(ctx, identity.endpoint, token, &reply, false); err != nil {
		return VerifiedActor{}, err
	}
	if !ValidActorID(reply.ActorID) || !reply.SessionExpiresAt.After(time.Now()) {
		return VerifiedActor{}, ErrIdentityUnavailable
	}
	var role ActorRole
	switch reply.Role {
	case "merchant":
		role = MerchantRole
	case "operator":
		role = OperatorRole
	case "customer":
		role = CustomerRole
	case "captain":
		role = CaptainRole
	default:
		return VerifiedActor{}, ErrIdentityUnavailable
	}
	return VerifiedActor{Subject: reply.ActorID, Role: role}, nil
}

func (identity *IdentitySessionHTTP) ResolveBrowserOwnerGrant(ctx context.Context, token, operation string) (VerifiedActor, error) {
	if identity == nil || identity.client == nil || identity.ownerGrantEndpoint == "" {
		return VerifiedActor{}, ErrIdentityUnavailable
	}
	var customer, captain, merchant, operator bool
	switch operation {
	case "listCurrentCustomerCarts", "getCurrentCustomerCart", "estimateCurrentCustomerCartMerchandise", "replaceCurrentCustomerCart",
		"listCurrentCustomerCheckoutIntents", "readCurrentCustomerCheckoutIntent", "recordCurrentCustomerCheckoutIntent", "listCurrentCustomerOrders",
		"listCurrentCustomerAddresses", "getCurrentCustomerAddress", "saveCurrentCustomerAddress", "evaluateCurrentCustomerDeliveryAddress", "reviewCurrentCustomerCheckout", "readCurrentCustomerCheckoutComposition", "recordCurrentCustomerCheckoutComposition", "listCurrentCustomerFavoriteStores", "getCurrentCustomerFavoriteStore", "setCurrentCustomerFavoriteStore":
		customer = true
	case "listOperatorStorePublicationReview", "getOperatorStoreFinancialStanding", "listCompanyEmployees", "registerCompanyEmployee", "getCompanyEmployee", "changeCompanyEmployeeProfile", "listCompanyEmployeeProfileChanges", "getCompanyEmployeeRegistrationAudit", "listOperatorCaptainStandings", "getOperatorCaptainStanding", "changeCaptainStandingByAuthorizedOperator", "listOperatorCatalogVerticals", "changeOperatorCatalogVertical", "listOperatorCatalogCategories", "changeOperatorCatalogCategory", "listOperatorSharedCatalogProducts", "createOperatorSharedCatalogDraft", "getCityStoreOperationalPolicy", "replaceCityStoreOperationalPolicy", "listCityStoreOperationalPolicyHistory", "getCityDeliveryPolicy", "replaceCityDeliveryPolicy", "previewCityDeliveryPolicy", "getCityFulfillmentPolicy", "replaceCityFulfillmentPolicy", "getOperatorStoreRegistrationPolicy", "changeOperatorStoreRegistrationPolicy", "listOperatorStoreRegistrationPolicyHistory", "listOperatorCaptainInterest", "markOperatorCaptainInterestContacted":
		operator = true
	case "listCurrentMerchantStores", "getMerchantStoreProfile", "changeMerchantStoreProfile", "getMerchantStoreRegistrationOptions", "registerMerchantStore", "getMerchantStoreRegistrationReceipt", "listCurrentMerchantStoreCatalog", "createCurrentMerchantCatalogDraft", "listCurrentMerchantSharedVariants", "attachCurrentMerchantSharedVariant", "updateCurrentMerchantCatalogDraft", "readCurrentMerchantCatalogDraftHistory", "readCurrentMerchantInventorySummary", "readMerchantCatalogImport", "startMerchantCatalogImport", "advanceMerchantCatalogImport", "listMerchantEmployees", "registerMerchantEmployee", "getMerchantEmployee", "changeMerchantEmployeeProfile", "listMerchantEmployeeProfileChanges", "getMerchantEmployeeRegistrationAudit":
		merchant = true
	case "readOrderPreparation":
		customer, operator = true, true
	case "getStoreOperationalAvailability", "updateStoreOperationalAvailability":
		merchant, operator = true, true
	case "getCurrentCaptainStanding":
		captain = true
	case "listCurrentActorNotifications", "markCurrentActorNotificationRead":
		customer, captain = true, true
	default:
		return VerifiedActor{}, ErrUnauthorized
	}
	if !validTokenSize(token, 68) {
		return VerifiedActor{}, ErrUnauthorized
	}
	var reply sessionReply
	if err := identity.readDecision(ctx, identity.ownerGrantEndpoint, token, operation, &reply, operator); err != nil {
		return VerifiedActor{}, err
	}
	if !ValidActorID(reply.ActorID) || !reply.SessionExpiresAt.After(time.Now()) {
		return VerifiedActor{}, ErrIdentityUnavailable
	}
	switch {
	case operator && reply.Role == "operator":
		return VerifiedActor{Subject: reply.ActorID, Role: OperatorRole}, nil
	case customer && reply.Role == "customer":
		return VerifiedActor{Subject: reply.ActorID, Role: CustomerRole}, nil
	case merchant && reply.Role == "merchant":
		return VerifiedActor{Subject: reply.ActorID, Role: MerchantRole}, nil
	case captain && reply.Role == "captain":
		return VerifiedActor{Subject: reply.ActorID, Role: CaptainRole}, nil
	default:
		return VerifiedActor{}, ErrIdentityUnavailable
	}
}

// RequireOperatorPermission asks the owner for an explicit current DSH grant
// for the same verified actor. A role alone does not confer a permission.
func (identity *IdentitySessionHTTP) RequireOperatorPermission(ctx context.Context, token, verifiedActorID, permission string) error {
	if identity == nil || identity.client == nil {
		return ErrIdentityUnavailable
	}
	switch permission {
	case "operations", "platform_policies", "hr", "merchant", "finance", "catalog":
	default:
		return ErrForbidden
	}
	if !ValidActorID(verifiedActorID) {
		return ErrForbidden
	}
	if !validBearer(token) {
		return ErrUnauthorized
	}
	var reply permissionReply
	if err := identity.read(ctx, identity.permissionBase+permission, token, &reply, true); err != nil {
		return err
	}
	if !ValidActorID(reply.ActorID) {
		return ErrIdentityUnavailable
	}
	// Recognize all Identity scopes in evidence, but only request DSH scopes.
	switch reply.Permission {
	case "operations", "merchant", "catalog", "marketing", "finance", "hr", "platform_policies":
	default:
		return ErrIdentityUnavailable
	}
	if reply.ActorID != verifiedActorID || reply.Permission != permission {
		return ErrForbidden
	}
	return nil
}
