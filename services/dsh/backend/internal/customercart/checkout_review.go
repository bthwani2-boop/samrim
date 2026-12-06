package customercart

import (
	"context"
	"database/sql"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraddress"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/stores"
	"github.com/lib/pq"
)

// Review is a non-persisted, version-bound DSH snapshot, not a quote or Order.
// Recipient contact is validated, never returned, logged, persisted or sent to WLT.
type checkoutReviewInput struct {
	SalesChannel           string
	ExpectedCartVersion    int64
	AddressID              string
	ExpectedAddressVersion int64
	RecipientPurpose       string
	RecipientName          string
	RecipientPhone         string
	DeliveryInstructions   string
	FulfillmentMode        string
}

// Required fields have no admissible zero value. Raw optional fields preserve
// presence, so explicit null cannot be mistaken for an omitted field.
type checkoutReviewWire struct {
	SalesChannel           string         `json:"salesChannel"`
	ExpectedCartVersion    int64          `json:"expectedCartVersion"`
	RecipientPurpose       string         `json:"recipientPurpose"`
	FulfillmentMode        string         `json:"fulfillmentMode"`
	AddressID              jsontext.Value `json:"addressId"`
	ExpectedAddressVersion jsontext.Value `json:"expectedAddressVersion"`
	RecipientName          jsontext.Value `json:"recipientName"`
	RecipientPhone         jsontext.Value `json:"recipientPhone"`
	DeliveryInstructions   jsontext.Value `json:"deliveryInstructions"`
}

type checkoutReviewResult struct {
	ActorID          string                           `json:"actorId"`
	StoreID          string                           `json:"storeId"`
	CartVersion      int64                            `json:"cartVersion"`
	SalesChannel     string                           `json:"salesChannel"`
	RecipientPurpose string                           `json:"recipientPurpose"`
	FulfillmentMode  string                           `json:"fulfillmentMode"`
	Merchandise      MerchandiseEstimate              `json:"merchandise"`
	Delivery         *DeliveryServiceability          `json:"delivery,omitempty"`
	DistanceFee      *DistanceFeeEstimate             `json:"distanceFeeEstimate,omitempty"`
	CheckoutReady    bool                             `json:"checkoutReady"`
	Blockers         []string                         `json:"blockers"`
	StoreSchedule    stores.CustomerScheduleEvidence  `json:"storeSchedule"`
	CityFulfillment  policies.CityFulfillmentEvidence `json:"cityFulfillmentPolicy"`
}

// The contracted recipient name and instructions admit 400 Unicode
// scalars in total, at up to twelve JSON bytes per escaped scalar.
const checkoutReviewMaxBody = 8 * 1024

var checkoutRecipientPhone = regexp.MustCompile(`^\+[1-9][0-9]{7,14}$`)

func validRecipientText(v string, max int) bool {
	return utf8.ValidString(v) && v == strings.TrimSpace(v) && utf8.RuneCountInString(v) >= 1 &&
		utf8.RuneCountInString(v) <= max && !strings.ContainsFunc(v, func(r rune) bool {
		return unicode.IsControl(r) || r == unicode.ReplacementChar || unicode.Is(unicode.Cf, r)
	})
}

func checkoutOptional[T any](raw jsontext.Value, dst *T) bool {
	return len(raw) == 0 || (string(raw) != "null" && json.Unmarshal(raw, dst) == nil)
}

func admitCheckoutReview(wire checkoutReviewWire) (checkoutReviewInput, bool) {
	v := checkoutReviewInput{
		SalesChannel: wire.SalesChannel, ExpectedCartVersion: wire.ExpectedCartVersion,
		RecipientPurpose: wire.RecipientPurpose, FulfillmentMode: wire.FulfillmentMode,
	}
	if !jsonwire.ValidVersion(v.ExpectedCartVersion) ||
		(v.SalesChannel != "DIRECT" && v.SalesChannel != "MARKETPLACE") ||
		!checkoutOptional(wire.AddressID, &v.AddressID) ||
		!checkoutOptional(wire.ExpectedAddressVersion, &v.ExpectedAddressVersion) ||
		!checkoutOptional(wire.RecipientName, &v.RecipientName) ||
		!checkoutOptional(wire.RecipientPhone, &v.RecipientPhone) ||
		!checkoutOptional(wire.DeliveryInstructions, &v.DeliveryInstructions) {
		return checkoutReviewInput{}, false
	}
	switch v.RecipientPurpose {
	case "SELF":
		if len(wire.RecipientName) != 0 || len(wire.RecipientPhone) != 0 || len(wire.DeliveryInstructions) != 0 {
			return checkoutReviewInput{}, false
		}
	case "OTHER":
		if !validRecipientText(v.RecipientName, 100) || !checkoutRecipientPhone.MatchString(v.RecipientPhone) ||
			(len(wire.DeliveryInstructions) != 0 && !validRecipientText(v.DeliveryInstructions, 300)) {
			return checkoutReviewInput{}, false
		}
	default:
		return checkoutReviewInput{}, false
	}
	switch v.FulfillmentMode {
	case "CUSTOMER_PICKUP":
		if len(wire.AddressID) != 0 || len(wire.ExpectedAddressVersion) != 0 || len(wire.DeliveryInstructions) != 0 {
			return checkoutReviewInput{}, false
		}
	case "BTHWANI_CAPTAIN", "PARTNER_CAPTAIN":
		if !customeraddress.ValidID(v.AddressID) || !jsonwire.ValidVersion(v.ExpectedAddressVersion) {
			return checkoutReviewInput{}, false
		}
	default:
		return checkoutReviewInput{}, false
	}
	return v, true
}

func decodeCheckoutReview(w http.ResponseWriter, r *http.Request) (checkoutReviewInput, bool) {
	var wire checkoutReviewWire
	if !publicid.Valid(r.PathValue("storeID")) ||
		!browseraccess.NativeOrAdmitted(r) || jsonwire.DecodeObject(w, r, checkoutReviewMaxBody, &wire) != nil {
		return checkoutReviewInput{}, false
	}
	return admitCheckoutReview(wire)
}
func (h *Handler) checkoutReview(w http.ResponseWriter, r *http.Request) {
	input, valid := decodeCheckoutReview(w, r)
	if !valid {
		jsonwire.WriteJSON(w, 400, map[string]string{"error": "INVALID_REQUEST"}, jsonwire.PlainErrorResponse)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	token := customeraccess.Credential(r)
	actor, status := h.Actor(ctx, token)
	if status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	tx, err := h.Begin(ctx, false)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	defer tx.Rollback()
	result, code, err := h.readCheckoutReview(ctx, tx, actor, r.PathValue("storeID"), input)
	if err != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if code != "" {
		h.RejectDecision(w, ctx, token, actor, http.StatusConflict, code)
		return
	}
	if tx.Commit() != nil {
		jsonwire.WriteJSON(w, 503, map[string]string{"error": "OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	if status = h.StillCurrent(ctx, token, actor); status != 200 {
		jsonwire.WriteJSON(w, status, map[string]string{"error": "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"}, jsonwire.PlainErrorResponse)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, result, jsonwire.PlainErrorResponse)
}

// One canonical read path for the non-payable review and pre-quote intent
// admission. Its result never establishes financial or fulfillment authority.
func (h *Handler) readCheckoutReview(ctx context.Context, tx *sql.Tx, actor, store string, input checkoutReviewInput) (checkoutReviewResult, string, error) {
	cart, err := h.snapshot(ctx, tx, actor, store)
	if err != nil {
		return checkoutReviewResult{}, "", err
	}
	if cart.Version != input.ExpectedCartVersion {
		return checkoutReviewResult{}, "CART_VERSION_CONFLICT", nil
	}
	amount, code := estimateFromSnapshot(cart)
	if code != "" {
		return checkoutReviewResult{}, code, nil
	}
	var city, relation string
	err = tx.QueryRowContext(ctx, `SELECT s.city_id,s.relation FROM `+pq.QuoteIdentifier(h.Schema())+`.stores s JOIN `+pq.QuoteIdentifier(h.Schema())+`.service_cities c ON c.id=s.city_id
		JOIN `+pq.QuoteIdentifier(h.Schema())+`.verticals v ON v.id=s.vertical_id
		WHERE s.id=$1 AND s.published AND c.active AND v.active
		AND (($2='DIRECT' AND s.relation IN ('DIRECT','MARKETPLACE'))
		  OR ($2='MARKETPLACE' AND s.relation='MARKETPLACE'))`, store, input.SalesChannel).Scan(&city, &relation)
	if errors.Is(err, sql.ErrNoRows) {
		return checkoutReviewResult{}, "SALES_CHANNEL_NOT_ELIGIBLE", nil
	}
	if err != nil {
		return checkoutReviewResult{}, "", err
	}
	result := checkoutReviewResult{ActorID: actor, StoreID: store, CartVersion: cart.Version, SalesChannel: input.SalesChannel,
		RecipientPurpose: input.RecipientPurpose, FulfillmentMode: input.FulfillmentMode, Merchandise: amount,
		CheckoutReady: false, Blockers: []string{"FULFILLMENT_MODE_NOT_ADMITTED", "PAYABLE_QUOTE_NOT_AVAILABLE", "PAYMENT_ALLOCATION_NOT_AVAILABLE"}}
	result.StoreSchedule, err = stores.ReadCustomerSchedule(ctx, tx, h.Schema(), store)
	if err != nil {
		return checkoutReviewResult{}, "", err
	}
	result.CityFulfillment, err = policies.ReadCityFulfillmentEvidence(ctx, tx, h.Schema(), city, relation, input.FulfillmentMode)
	if err != nil {
		return checkoutReviewResult{}, "", err
	}
	if input.AddressID != "" {
		delivery, err := h.readDeliveryServiceability(ctx, tx, actor, store, input.AddressID)
		if err != nil {
			return checkoutReviewResult{}, "", err
		}
		if delivery.Evidence == nil {
			return checkoutReviewResult{}, "ADDRESS_OR_SERVICEABILITY_UNAVAILABLE", nil
		}
		if delivery.Evidence.AddressVersion != input.ExpectedAddressVersion {
			return checkoutReviewResult{}, "ADDRESS_VERSION_CONFLICT", nil
		}
		result.Delivery = &delivery
		result.DistanceFee, err = h.readDistanceFeeEstimate(ctx, tx, delivery)
		if err != nil {
			return checkoutReviewResult{}, "", err
		}
		if delivery.Status != "SERVICEABLE" {
			result.Blockers = append(result.Blockers, "ADDRESS_UNSERVICEABLE")
		}
	}
	return result, "", nil
}
