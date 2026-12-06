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

// Each admitted operation names one destination and its exact allowed roles.
// The role is authenticated by the sealed purpose, not an additional client claim.
type ownerGrantOperation struct {
	destination string
	id          string
	roles       []string
	permission  string // exact current Operator permission; empty for participant operations
}

func ownerOperationFrom(headers http.Header) (ownerGrantOperation, bool) {
	values := headers.Values(ownerOperationHeader)
	if len(values) != 1 {
		return ownerGrantOperation{}, false
	}
	var roles []string
	destination := "dsh"
	permission := ""
	switch values[0] {
	case "listCurrentCustomerCarts", "getCurrentCustomerCart", "estimateCurrentCustomerCartMerchandise", "replaceCurrentCustomerCart",
		"listCurrentCustomerCheckoutIntents", "readCurrentCustomerCheckoutIntent", "recordCurrentCustomerCheckoutIntent", "listCurrentCustomerOrders",
		"listCurrentCustomerAddresses", "getCurrentCustomerAddress", "saveCurrentCustomerAddress", "evaluateCurrentCustomerDeliveryAddress", "reviewCurrentCustomerCheckout", "readCurrentCustomerCheckoutComposition", "recordCurrentCustomerCheckoutComposition", "listCurrentCustomerFavoriteStores", "getCurrentCustomerFavoriteStore", "setCurrentCustomerFavoriteStore":
		roles = []string{"customer"}
	case "getCurrentCustomerWalletBalance", "listCurrentCustomerWalletTransactions", "getCurrentCustomerOrderPaymentAllocation":
		destination, roles = "wlt", []string{"customer"}
	case "getCurrentCaptainPersonalFundingBalance", "listCurrentCaptainPersonalFundingTransactions":
		destination, roles = "wlt", []string{"captain"}
	case "listCurrentMerchantStores", "getMerchantStoreProfile", "changeMerchantStoreProfile", "getMerchantStoreRegistrationOptions", "registerMerchantStore", "getMerchantStoreRegistrationReceipt", "listCurrentMerchantStoreCatalog", "createCurrentMerchantCatalogDraft", "listCurrentMerchantSharedVariants", "attachCurrentMerchantSharedVariant", "updateCurrentMerchantCatalogDraft", "readCurrentMerchantCatalogDraftHistory", "readCurrentMerchantInventorySummary", "readMerchantCatalogImport", "startMerchantCatalogImport", "advanceMerchantCatalogImport", "listMerchantEmployees", "registerMerchantEmployee", "getMerchantEmployee", "changeMerchantEmployeeProfile", "listMerchantEmployeeProfileChanges", "getMerchantEmployeeRegistrationAudit":
		roles = []string{"merchant"}
	case "getOwnedMerchantCommercialAgreementReview", "recordIsolatedMerchantAgreementDecision":
		destination, roles = "wlt", []string{"merchant"}
	case "getOperatorCommercialAgreementReview", "recordIsolatedFinanceAgreementProposal", "recordIsolatedFinanceAgreementDecision":
		destination, roles, permission = "wlt", []string{"operator"}, "finance"
	case "getOperatorStoreFinancialStanding":
		roles, permission = []string{"operator"}, "finance"
	case "listOperatorStorePublicationReview":
		roles, permission = []string{"operator"}, "merchant"
	case "listCompanyEmployees", "registerCompanyEmployee", "getCompanyEmployee", "changeCompanyEmployeeProfile", "listCompanyEmployeeProfileChanges", "getCompanyEmployeeRegistrationAudit":
		roles, permission = []string{"operator"}, "hr"
	case "listOperatorCatalogVerticals", "changeOperatorCatalogVertical", "listOperatorCatalogCategories", "changeOperatorCatalogCategory", "listOperatorSharedCatalogProducts", "createOperatorSharedCatalogDraft":
		roles, permission = []string{"operator"}, "catalog"
	case "listOperatorCaptainStandings", "getOperatorCaptainStanding", "changeCaptainStandingByAuthorizedOperator", "listOperatorCaptainInterest", "markOperatorCaptainInterestContacted":
		roles, permission = []string{"operator"}, "operations"
	case "readOrderPreparation":
		roles, permission = []string{"customer", "operator"}, "operations"
	case "getStoreOperationalAvailability", "updateStoreOperationalAvailability":
		roles, permission = []string{"merchant", "operator"}, "operations"
	case "getCityStoreOperationalPolicy", "replaceCityStoreOperationalPolicy", "listCityStoreOperationalPolicyHistory", "getCityDeliveryPolicy", "replaceCityDeliveryPolicy", "previewCityDeliveryPolicy", "getCityFulfillmentPolicy", "replaceCityFulfillmentPolicy", "getOperatorStoreRegistrationPolicy", "changeOperatorStoreRegistrationPolicy", "listOperatorStoreRegistrationPolicyHistory":
		roles, permission = []string{"operator"}, "platform_policies"
	case "getCurrentCaptainStanding":
		roles = []string{"captain"}
	case "listCurrentActorNotifications", "markCurrentActorNotificationRead":
		roles = []string{"customer", "captain"}
	default:
		return ownerGrantOperation{}, false
	}
	return ownerGrantOperation{destination: destination, id: values[0], roles: roles, permission: permission}, true
}

func (o ownerGrantOperation) purpose(role string) ([]byte, bool) {
	for _, admitted := range o.roles {
		if role == admitted {
			return []byte("bthwani:v1:" + o.destination + ":" + role + ":" + o.id), true
		}
	}
	return nil, false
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

func (h *browserSessionHTTP) issueOwnerGrant(w http.ResponseWriter, ctx context.Context, scope browserSessionScope, credentials browserSessionCredentials, expected *SessionContext, expectedFamily string, operation ownerGrantOperation) {
	purpose, allowed := operation.purpose(scope.role)
	if !allowed || expected == nil || expectedFamily == "" {
		browserFailure(w, ErrForbidden)
		return
	}
	principal, family, err := h.owner.observeBrowserSession(ctx, scope, credentials)
	if err != nil {
		browserFailure(w, err)
		return
	}
	if principal.ActorID != expected.ActorID || family != expectedFamily {
		browserFailure(w, ErrPersistentContextChanged)
		return
	}
	if scope.role == "operator" {
		if operation.permission == "" {
			browserFailure(w, ErrForbidden)
			return
		}
		permission, err := h.owner.LookupPermission(ctx, *credentials.access, operation.permission)
		if err != nil {
			browserFailure(w, err)
			return
		}
		if permission.ActorID != principal.ActorID || permission.Role != principal.Role {
			browserFailure(w, ErrUnauthorized)
			return
		}
		if permission.ExpiresAt.Before(principal.ExpiresAt) {
			principal.ExpiresAt = permission.ExpiresAt
		}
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
	}{h.ownerGrants.issue(*credentials.access, expires, purpose), expires})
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
	operation, ok := ownerOperationFrom(r.Header)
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
	var digest [32]byte
	var expires time.Time
	var role string
	for _, candidate := range operation.roles {
		purpose, _ := operation.purpose(candidate)
		decoded, deadline, err := h.ownerGrants.read(raw, purpose)
		if err == nil {
			digest, expires, role = decoded, deadline, candidate
			break
		}
	}
	if role == "" {
		deny()
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	principal, _, err := h.owner.observeBrowserSession(ctx, browserSessionScope{role: role}, browserSessionCredentials{access: &digest})
	if errors.Is(err, ErrUnauthorized) || !expires.After(time.Now()) {
		deny()
		return
	}
	if err != nil {
		browserFailure(w, err)
		return
	}
	if role == "operator" {
		if operation.permission == "" {
			browserFailure(w, ErrForbidden)
			return
		}
		permission, err := h.owner.LookupPermission(ctx, digest, operation.permission)
		if errors.Is(err, ErrUnauthorized) {
			deny()
			return
		}
		if err != nil {
			browserFailure(w, err)
			return
		}
		if permission.ActorID != principal.ActorID || permission.Role != principal.Role {
			deny()
			return
		}
		if permission.ExpiresAt.Before(principal.ExpiresAt) {
			principal.ExpiresAt = permission.ExpiresAt
		}
	}
	if !principal.ExpiresAt.After(time.Now()) || !expires.After(time.Now()) {
		deny()
		return
	}
	if expires.Before(principal.ExpiresAt) {
		principal.ExpiresAt = expires
	}
	// The WLT decision may need a current DSH Store ownership projection.
	// Issue a distinct read-only DSH grant from the very same access digest,
	// without forwarding the WLT grant to DSH or extending its lifetime.
	if operation.destination == "wlt" && role == "operator" {
		standing := ownerGrantOperation{destination: "dsh", id: "getOperatorStoreFinancialStanding", roles: []string{"operator"}}
		purpose, _ := standing.purpose(role)
		respond(w, http.StatusOK, struct {
			Principal
			Permission    string `json:"permission"`
			StandingGrant string `json:"standingGrant"`
		}{principal, "finance", h.ownerGrants.issue(digest, principal.ExpiresAt, purpose)})
		return
	}
	if operation.destination == "wlt" && role == "merchant" {
		standing := ownerGrantOperation{destination: "dsh", id: "listCurrentMerchantStores", roles: []string{"merchant"}}
		purpose, _ := standing.purpose(role)
		respond(w, http.StatusOK, struct {
			Principal
			StandingGrant string `json:"standingGrant"`
		}{principal, h.ownerGrants.issue(digest, principal.ExpiresAt, purpose)})
		return
	}
	respond(w, http.StatusOK, principal)
}
