package session

import (
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
)

func grantOperation(t *testing.T, id string) ownerGrantOperation {
	t.Helper()
	h := http.Header{}
	h.Set(ownerOperationHeader, id)
	op, ok := ownerOperationFrom(h)
	if !ok {
		t.Fatal("operation rejected", id)
	}
	return op
}
func grantPurpose(t *testing.T, id, role string) []byte {
	t.Helper()
	purpose, ok := grantOperation(t, id).purpose(role)
	if !ok {
		t.Fatal("role rejected", id, role)
	}
	return purpose
}
func TestOwnerGrantSealing(t *testing.T) {
	codec, err := newOwnerGrantCodec()
	if err != nil {
		t.Fatal(err)
	}
	other, err := newOwnerGrantCodec()
	if err != nil {
		t.Fatal(err)
	}
	operations := []struct {
		id    string
		roles []string
	}{
		{"listCurrentCustomerCarts", []string{"customer"}},
		{"listCurrentCustomerAddresses", []string{"customer"}},
		{"getCurrentCustomerAddress", []string{"customer"}},
		{"saveCurrentCustomerAddress", []string{"customer"}},
		{"evaluateCurrentCustomerDeliveryAddress", []string{"customer"}},
		{"reviewCurrentCustomerCheckout", []string{"customer"}},
		{"readCurrentCustomerCheckoutComposition", []string{"customer"}},
		{"recordCurrentCustomerCheckoutComposition", []string{"customer"}},
		{"listCurrentCustomerFavoriteStores", []string{"customer"}},
		{"getCurrentCustomerFavoriteStore", []string{"customer"}},
		{"setCurrentCustomerFavoriteStore", []string{"customer"}},
		{"getCurrentCustomerCart", []string{"customer"}},
		{"estimateCurrentCustomerCartMerchandise", []string{"customer"}},
		{"replaceCurrentCustomerCart", []string{"customer"}},
		{"listCurrentCustomerCheckoutIntents", []string{"customer"}},
		{"readCurrentCustomerCheckoutIntent", []string{"customer"}},
		{"recordCurrentCustomerCheckoutIntent", []string{"customer"}},
		{"listCurrentCustomerOrders", []string{"customer"}},
		{"readOrderPreparation", []string{"customer", "operator"}},
		{"getCurrentCustomerWalletBalance", []string{"customer"}},
		{"listCurrentCustomerWalletTransactions", []string{"customer"}},
		{"getCurrentCustomerOrderPaymentAllocation", []string{"customer"}},
		{"getCurrentCaptainPersonalFundingBalance", []string{"captain"}},
		{"listCurrentCaptainPersonalFundingTransactions", []string{"captain"}},
		{"getCurrentCaptainCodCoverage", []string{"captain"}},
		{"getCurrentCaptainCodHold", []string{"captain"}},
		{"getCityStoreOperationalPolicy", []string{"operator"}},
		{"replaceCityStoreOperationalPolicy", []string{"operator"}},
		{"listCityStoreOperationalPolicyHistory", []string{"operator"}},
		{"getCityDeliveryPolicy", []string{"operator"}},
		{"replaceCityDeliveryPolicy", []string{"operator"}},
		{"previewCityDeliveryPolicy", []string{"operator"}},
		{"getCityFulfillmentPolicy", []string{"operator"}},
		{"replaceCityFulfillmentPolicy", []string{"operator"}},
		{"readOrderStageTarget", []string{"operator"}},
		{"getOperatorStoreRegistrationPolicy", []string{"operator"}},
		{"changeOperatorStoreRegistrationPolicy", []string{"operator"}},
		{"listOperatorStoreRegistrationPolicyHistory", []string{"operator"}},
		{"getCurrentCaptainStanding", []string{"captain"}},
		{"getCurrentCaptainActiveAssignment", []string{"captain"}},
		{"listCurrentCaptainDispatchOffers", []string{"captain"}},
		{"acceptCurrentCaptainDispatchOffer", []string{"captain"}},
		{"declineCurrentCaptainDispatchOffer", []string{"captain"}},
		{"listOperatorStorePublicationReview", []string{"operator"}},
		{"listOperatorCaptainInterest", []string{"operator"}},
		{"markOperatorCaptainInterestContacted", []string{"operator"}},
		{"listOperatorCatalogVerticals", []string{"operator"}},
		{"changeOperatorCatalogVertical", []string{"operator"}},
		{"listOperatorCatalogCategories", []string{"operator"}},
		{"changeOperatorCatalogCategory", []string{"operator"}},
		{"listOperatorSharedCatalogProducts", []string{"operator"}},
		{"createOperatorSharedCatalogDraft", []string{"operator"}},
		{"listOperatorCaptainStandings", []string{"operator"}},
		{"getOperatorCaptainStanding", []string{"operator"}},
		{"changeCaptainStandingByAuthorizedOperator", []string{"operator"}},
		{"listCurrentMerchantStores", []string{"merchant"}},
		{"getMerchantStoreProfile", []string{"merchant"}},
		{"changeMerchantStoreProfile", []string{"merchant"}},
		{"getStoreOperationalAvailability", []string{"merchant", "operator"}},
		{"updateStoreOperationalAvailability", []string{"merchant", "operator"}},
		{"getMerchantStoreRegistrationOptions", []string{"merchant"}},
		{"registerMerchantStore", []string{"merchant"}},
		{"listCurrentMerchantStoreCatalog", []string{"merchant"}},
		{"createCurrentMerchantCatalogDraft", []string{"merchant"}},
		{"listCurrentMerchantSharedVariants", []string{"merchant"}},
		{"attachCurrentMerchantSharedVariant", []string{"merchant"}},
		{"updateCurrentMerchantCatalogDraft", []string{"merchant"}},
		{"readCurrentMerchantCatalogDraftHistory", []string{"merchant"}},
		{"readCurrentMerchantInventorySummary", []string{"merchant"}},
		{"readMerchantCatalogImport", []string{"merchant"}},
		{"startMerchantCatalogImport", []string{"merchant"}},
		{"advanceMerchantCatalogImport", []string{"merchant"}},
		{"listMerchantEmployees", []string{"merchant"}},
		{"registerMerchantEmployee", []string{"merchant"}},
		{"getMerchantEmployee", []string{"merchant"}},
		{"changeMerchantEmployeeProfile", []string{"merchant"}},
		{"listMerchantEmployeeProfileChanges", []string{"merchant"}},
		{"getMerchantEmployeeRegistrationAudit", []string{"merchant"}},
		{"getMerchantStoreRegistrationReceipt", []string{"merchant"}},
		{"getOperatorCommercialAgreementReview", []string{"operator"}},
		{"recordIsolatedFinanceAgreementProposal", []string{"operator"}},
		{"recordIsolatedFinanceAgreementDecision", []string{"operator"}},
		{"getOperatorStoreFinancialStanding", []string{"operator"}},
		{"listCompanyEmployees", []string{"operator"}},
		{"registerCompanyEmployee", []string{"operator"}},
		{"getCompanyEmployee", []string{"operator"}},
		{"changeCompanyEmployeeProfile", []string{"operator"}},
		{"listCompanyEmployeeProfileChanges", []string{"operator"}},
		{"getCompanyEmployeeRegistrationAudit", []string{"operator"}},
		{"getOwnedMerchantCommercialAgreementReview", []string{"merchant"}},
		{"recordIsolatedMerchantAgreementDecision", []string{"merchant"}},
		{"listCurrentActorNotifications", []string{"customer", "captain"}},
		{"markCurrentActorNotificationRead", []string{"customer", "captain"}},
	}
	type purposeCase struct {
		id, role string
		data     []byte
	}
	var purposes []purposeCase
	for _, op := range operations {
		operation := grantOperation(t, op.id)
		for _, role := range []string{"customer", "captain", "merchant", "operator", ""} {
			allowed := false
			for _, admitted := range op.roles {
				if role == admitted {
					allowed = true
				}
			}
			data, ok := operation.purpose(role)
			if ok != allowed {
				t.Fatal("incorrect role admission", op.id, role)
			}
			if allowed {
				purposes = append(purposes, purposeCase{op.id, role, data})
			}
		}
	}
	digest := [32]byte{7}
	expires := time.Now().UTC().Add(time.Minute).Truncate(time.Second)
	for _, from := range purposes {
		grant := codec.issue(digest, expires, from.data)
		for _, to := range purposes {
			got, deadline, err := codec.read(grant, to.data)
			if from.id == to.id && from.role == to.role {
				if err != nil || got != digest || deadline != expires {
					t.Fatal("lost purpose", from.id, from.role)
				}
			} else if err == nil {
				t.Fatal("cross-purpose grant accepted", from.id, from.role, to.id, to.role)
			}
		}
		foreign := "wlt"
		if grantOperation(t, from.id).destination == "wlt" {
			foreign = "dsh"
		}
		if _, _, err := codec.read(grant, []byte("bthwani:v1:"+foreign+":"+from.role+":"+from.id)); err == nil {
			t.Fatal("destination crossed")
		}
		tampered := "A" + grant[1:]
		if strings.HasPrefix(grant, "A") {
			tampered = "B" + grant[1:]
		}
		for _, invalid := range []string{tampered, grant + "=", codec.issue(digest, time.Now().Add(-time.Second), from.data)} {
			if _, _, err := codec.read(invalid, from.data); err == nil {
				t.Fatal("invalid grant accepted")
			}
		}
		if _, _, err := other.read(grant, from.data); err == nil {
			t.Fatal("foreign process grant accepted")
		}
	}
}

func TestOwnerGrantOperationSelection(t *testing.T) {
	h := http.Header{}
	for _, values := range [][]string{nil, {""}, {"getCurrentCaptainStanding", "getCurrentCaptainStanding"}, {"getCurrentMerchantStoreProfile"}} {
		h[http.CanonicalHeaderKey(ownerOperationHeader)] = values
		if _, ok := ownerOperationFrom(h); ok {
			t.Fatal("ambiguous or unsupported selector", values)
		}
	}
	_ = grantPurpose(t, "listCurrentActorNotifications", "customer")
	_ = grantPurpose(t, "listCurrentActorNotifications", "captain")
}

func TestCustomerOrderOwnerGrantPurposes(t *testing.T) {
	codec, err := newOwnerGrantCodec()
	if err != nil {
		t.Fatal(err)
	}
	for _, operation := range []string{"listCurrentCustomerOrders", "readOrderPreparation"} {
		headers := http.Header{}
		headers.Set(ownerOperationHeader, operation)
		admitted, ok := ownerOperationFrom(headers)
		if !ok {
			t.Fatalf("missing order operation %s", operation)
		}
		purpose, allowed := admitted.purpose("customer")
		if !allowed {
			t.Fatal("Customer denied")
		}
		for _, role := range []string{"captain", "merchant", "operator"} {
			if operation == "readOrderPreparation" && role == "operator" {
				if !slices.Equal(admitted.permissions, []string{"operations"}) {
					t.Fatal("preparation must require Operations")
				}
				operator, allowed := admitted.purpose(role)
				if !allowed || string(operator) == string(purpose) {
					t.Fatal("operator scope not distinct")
				}
				token := codec.issue([32]byte{5}, time.Now().Add(time.Minute), operator)
				if _, _, err := codec.read(token, purpose); err == nil {
					t.Fatal("operator grant crossed role")
				}
				continue
			}
			if _, allowed := admitted.purpose(role); allowed {
				t.Fatal("foreign role granted", role)
			}
		}
		token := codec.issue([32]byte{5}, time.Now().Add(time.Minute), purpose)
		if _, _, err := codec.read(token, purpose); err != nil {
			t.Fatal(err)
		}
		for _, other := range []string{"listCurrentCustomerOrders", "readOrderPreparation", "listCurrentCustomerCarts", "listCurrentActorNotifications"} {
			if other == operation {
				continue
			}
			headers.Set(ownerOperationHeader, other)
			alternate, ok := ownerOperationFrom(headers)
			if !ok {
				t.Fatal("missing purpose", other)
			}
			wrong, allowed := alternate.purpose("customer")
			if !allowed {
				t.Fatal("missing Customer role", other)
			}
			if _, _, err := codec.read(token, wrong); err == nil {
				t.Fatal("grant crossed operation", other)
			}
		}
	}
}

func TestOperatorOwnerGrantPermissionBinding(t *testing.T) {
	for _, op := range []string{"listCompanyEmployees", "registerCompanyEmployee", "getCompanyEmployee", "changeCompanyEmployeeProfile", "listCompanyEmployeeProfileChanges", "getCompanyEmployeeRegistrationAudit"} {
		if !slices.Equal(grantOperation(t, op).permissions, []string{"hr"}) {
			t.Fatal("wrong company employee grant permission", op)
		}
	}
	for _, op := range []string{"getOperatorCommercialAgreementReview", "recordIsolatedFinanceAgreementProposal", "recordIsolatedFinanceAgreementDecision", "getOperatorStoreFinancialStanding"} {
		if !slices.Equal(grantOperation(t, op).permissions, []string{"finance"}) {
			t.Fatal("wrong finance permission", op)
		}
	}
	for _, op := range []string{"listOperatorCaptainStandings", "getOperatorCaptainStanding", "changeCaptainStandingByAuthorizedOperator", "getStoreOperationalAvailability", "updateStoreOperationalAvailability"} {
		if !slices.Equal(grantOperation(t, op).permissions, []string{"operations"}) {
			t.Fatal("wrong Captain review permission", op)
		}
	}
	if len(grantOperation(t, "listMerchantEmployees").permissions) != 0 {
		t.Fatal("merchant must not acquire operator scope")
	}
}

func TestOperatorCatalogGrantPurpose(t *testing.T) {
	for _, op := range []string{"listOperatorCatalogVerticals", "changeOperatorCatalogVertical", "listOperatorCatalogCategories", "changeOperatorCatalogCategory", "listOperatorSharedCatalogProducts", "createOperatorSharedCatalogDraft"} {
		grant := grantOperation(t, op)
		if !slices.Equal(grant.permissions, []string{"catalog"}) || grant.destination != "dsh" || len(grant.roles) != 1 || grant.roles[0] != "operator" {
			t.Fatal("invalid catalog authority", op)
		}
	}
}

func TestOperatorPolicyGrantPurpose(t *testing.T) {
	for _, op := range []string{"getCityStoreOperationalPolicy", "replaceCityStoreOperationalPolicy", "listCityStoreOperationalPolicyHistory", "getCityDeliveryPolicy", "replaceCityDeliveryPolicy", "previewCityDeliveryPolicy", "getCityFulfillmentPolicy", "replaceCityFulfillmentPolicy", "readOrderStageTarget", "getOperatorStoreRegistrationPolicy", "changeOperatorStoreRegistrationPolicy", "listOperatorStoreRegistrationPolicyHistory"} {
		grant := grantOperation(t, op)
		want := []string{"platform_policies"}
		switch op {
		case "replaceCityStoreOperationalPolicy", "replaceCityDeliveryPolicy", "replaceCityFulfillmentPolicy", "readOrderStageTarget":
			want = append(want, "operations")
		case "changeOperatorStoreRegistrationPolicy":
			want = append(want, "merchant")
		}
		if !slices.Equal(grant.permissions, want) || grant.destination != "dsh" || len(grant.roles) != 1 || grant.roles[0] != "operator" {
			t.Fatalf("invalid policy grant %s: %+v", op, grant)
		}
	}
}

func TestOperatorCaptainInterestGrantPurpose(t *testing.T) {
	for _, op := range []string{"listOperatorCaptainInterest", "markOperatorCaptainInterestContacted"} {
		grant := grantOperation(t, op)
		if grant.destination != "dsh" || !slices.Equal(grant.permissions, []string{"operations"}) || len(grant.roles) != 1 || grant.roles[0] != "operator" {
			t.Fatal("invalid Captain interest scope", op)
		}
	}
}

func TestOperatorPublicationGrantPurpose(t *testing.T) {
	grant := grantOperation(t, "listOperatorStorePublicationReview")
	if grant.destination != "dsh" || !slices.Equal(grant.permissions, []string{"merchant"}) || len(grant.roles) != 1 || grant.roles[0] != "operator" {
		t.Fatal("publication review must retain exact merchant permission", grant)
	}
}
