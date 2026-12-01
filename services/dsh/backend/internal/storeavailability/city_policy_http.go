package storeavailability

import (
	"errors"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

// NewCityPolicyHandler exposes DSH city policy read and, only when a DSH
// writer is supplied, a versioned full-replacement command. All private
// policy surfaces require the current Identity Operator/platform_policies grant.
func NewCityPolicyHandler(identity IdentitySessions, policies CityPolicyReader, writers ...CityPolicyWriter) (http.Handler, error) {
	if identity == nil {
		return nil, ErrUnauthorized
	}
	if policies == nil || len(writers) > 1 || (len(writers) == 1 && writers[0] == nil) {
		return nil, ErrPolicyUnavailable
	}
	var writer CityPolicyWriter
	if len(writers) == 1 {
		writer = writers[0]
	}
	mux := http.NewServeMux()
	const path = "/v1/operators/cities/{cityID}/store-availability-policy"
	mux.HandleFunc("GET "+path, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		actor, ok := authorizeCityPolicyOperator(w, r, identity)
		if !ok {
			return
		}
		current, err := policies.ReadCityPolicy(r.Context(), r.PathValue("cityID"))
		if err != nil {
			writeFailure(w, err)
			return
		}
		// A read must not disclose data after its original authorization changes.
		if !recheckCityPolicyOperator(w, r, identity, actor) {
			return
		}
		if !validCityPolicyProjection(current, r.PathValue("cityID")) {
			writeFailure(w, ErrPolicyUnavailable)
			return
		}
		writeJSON(w, http.StatusOK, current)
	})
	if owner, ok := policies.(cityFulfillmentPolicyOwner); ok {
		const fulfillmentPath = "/v1/operators/cities/{cityID}/fulfillment-policy/{relation}"
		mux.HandleFunc("GET "+fulfillmentPath, cityFulfillmentPolicyHandler(identity, owner))
		if writer != nil {
			mux.HandleFunc("PATCH "+fulfillmentPath, cityFulfillmentPolicyHandler(identity, owner))
		}
	}
	if history, ok := policies.(CityPolicyHistoryReader); ok {
		mux.HandleFunc("GET "+path+"/history", cityPolicyHistoryHandler(identity, history))
	}
	if delivery, ok := policies.(CityDeliveryPolicyReader); ok {
		mux.HandleFunc("GET /v1/operators/cities/{cityID}/delivery-policy", cityDeliveryPolicyHandler(identity, delivery))
		mux.HandleFunc("POST /v1/operators/cities/{cityID}/delivery-policy/preview", cityDeliveryPolicyPreviewHandler(identity, delivery))
		if deliveryWriter, ok := policies.(CityDeliveryPolicyWriter); ok {
			mux.HandleFunc("PATCH /v1/operators/cities/{cityID}/delivery-policy", cityDeliveryPolicyWriteHandler(identity, deliveryWriter))
		}
	}
	if writer != nil {
		mux.HandleFunc("PATCH "+path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			actor, ok := authorizeCityPolicyOperator(w, r, identity)
			if !ok {
				return
			}
			var input struct {
				OperationID           string `json:"operationId"`
				ExpectedVersion       *int64 `json:"expectedVersion"`
				MaxPauseSeconds       *int   `json:"maxPauseSeconds"`
				MaxPreparationMinutes *int   `json:"maxPreparationMinutes"`
				Reason                string `json:"reason"`
			}
			if decodeUniqueJSON(w, r, 8*1024, &input) != nil ||
				input.ExpectedVersion == nil || input.MaxPauseSeconds == nil || input.MaxPreparationMinutes == nil {
				writeFailure(w, ErrInvalidChange)
				return
			}
			change := CityPolicyChange{
				CityID: r.PathValue("cityID"), OperationID: input.OperationID,
				ExpectedVersion: *input.ExpectedVersion, MaxPauseSeconds: *input.MaxPauseSeconds,
				MaxPreparationMinutes: *input.MaxPreparationMinutes, Reason: input.Reason,
			}
			if !validCityPolicyChange(change) {
				writeFailure(w, ErrInvalidChange)
				return
			}
			// Recheck after parsing, immediately before invoking the sole owner.
			// An already dispatched command retains its immutable receipt semantics.
			if !recheckCityPolicyOperator(w, r, identity, actor) {
				return
			}
			result, replay, err := writer.ApplyCityPolicy(r.Context(), actor, change)
			if err != nil {
				writeFailure(w, err)
				return
			}
			if !matchesCityPolicyChange(result, actor, change) {
				writeFailure(w, ErrUnknownResult)
				return
			}
			writeJSON(w, http.StatusOK, struct {
				Policy CityPolicy `json:"policy"`
				Replay bool       `json:"replay"`
			}{Policy: result, Replay: replay})
		})
	}
	return mux, nil
}

func authorizeCityPolicyOperator(w http.ResponseWriter, r *http.Request, identity IdentitySessions) (string, bool) {
	return authorizePolicyOperator(w, r, identity, r.URL.RawQuery == "")
}

func recheckCityPolicyOperator(w http.ResponseWriter, r *http.Request, identity IdentitySessions, actor string) bool {
	current, ok := authorizeCityPolicyOperator(w, r, identity)
	if !ok {
		return false
	}
	if current != actor {
		writeFailure(w, ErrForbidden)
		return false
	}
	return true
}

// queryAllowed is determined by the endpoint: history accepts validated
// pagination only; other operations reject selectors. All reject bare queries
// and GET request content before reaching the policy owner.
func authorizePolicyOperator(w http.ResponseWriter, r *http.Request, identity IdentitySessions, queryAllowed bool) (string, bool) {
	token, ok := bearerToken(r)
	if !ok {
		writeFailure(w, ErrUnauthorized)
		return "", false
	}
	if !queryAllowed || r.URL.ForceQuery || !cityPolicyIDRule.MatchString(r.PathValue("cityID")) {
		writeFailure(w, ErrInvalidChange)
		return "", false
	}
	actor, err := identity.ResolveCurrentSession(r.Context(), token)
	switch {
	case errors.Is(err, ErrIdentityUnavailable):
		writeFailure(w, ErrIdentityUnavailable)
		return "", false
	case err != nil || !identityaccess.ValidActorID(actor.Subject):
		writeFailure(w, ErrUnauthorized)
		return "", false
	case actor.Role != OperatorRole:
		writeFailure(w, ErrForbidden)
		return "", false
	}
	if err = identity.RequireOperatorPermission(r.Context(), token, actor.Subject, "platform_policies"); err != nil {
		switch {
		case errors.Is(err, ErrIdentityUnavailable):
			writeFailure(w, ErrIdentityUnavailable)
		case errors.Is(err, ErrUnauthorized):
			writeFailure(w, ErrUnauthorized)
		default:
			writeFailure(w, ErrForbidden)
		}
		return "", false
	}
	if r.Method == http.MethodGet && (r.ContentLength != 0 || len(r.TransferEncoding) != 0) {
		writeFailure(w, ErrInvalidChange)
		return "", false
	}
	return actor.Subject, true
}
