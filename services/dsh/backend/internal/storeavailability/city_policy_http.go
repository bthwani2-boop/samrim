package storeavailability

import (
	"context"
	"errors"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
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
		authority := policyAuthority{identity: identity, operation: "getCityStoreOperationalPolicy", queryAllowed: r.URL.RawQuery == ""}
		actor, ok := authority.admit(w, r)
		if !ok {
			return
		}
		current, err := policies.ReadCityPolicy(r.Context(), r.PathValue("cityID"))
		if !authority.recheck(w, r, actor) {
			return
		}
		if err != nil {
			writeFailure(w, err)
			return
		}
		if current == (CityPolicy{CityID: r.PathValue("cityID")}) {
			writeJSON(w, http.StatusOK, struct {
				CityID  string `json:"cityId"`
				Version int64  `json:"version"`
			}{current.CityID, 0})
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
			authority := policyAuthority{identity: identity, operation: "replaceCityStoreOperationalPolicy", queryAllowed: r.URL.RawQuery == ""}
			actor, ok := authority.admit(w, r)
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
			if !authority.recheck(w, r, actor) {
				return
			}
			result, replay, err := writer.ApplyCityPolicy(r.Context(), actor, change)
			if !authority.settle(w, r, actor) {
				return
			}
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

// One policy authorization boundary for all city policy families. A matched
// handler supplies the exact owner purpose; browser callers cannot choose it.
type policyAuthority struct {
	identity     IdentitySessions
	operation    string
	queryAllowed bool
}

func (a policyAuthority) admit(w http.ResponseWriter, r *http.Request) (string, bool) {
	actor, err := a.resolve(r)
	if err != nil {
		writeFailure(w, err)
		return "", false
	}
	return actor, true
}
func (a policyAuthority) confirm(r *http.Request, actor string) error {
	current, err := a.resolve(r)
	if err != nil {
		return err
	}
	if current != actor {
		return ErrForbidden
	}
	return nil
}
func (a policyAuthority) recheck(w http.ResponseWriter, r *http.Request, actor string) bool {
	if err := a.confirm(r, actor); err != nil {
		writeFailure(w, err)
		return false
	}
	return true
}

// After dispatch a failed authority check cannot establish whether the
// original immutable command committed. Suppress the receipt, not the key.
func (a policyAuthority) settle(w http.ResponseWriter, r *http.Request, actor string) bool {
	if err := a.confirm(r, actor); err != nil {
		writeFailure(w, ErrUnknownResult)
		return false
	}
	return true
}
func (a policyAuthority) resolve(r *http.Request) (string, error) {
	if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
		return "", ErrForbidden
	}
	browser := len(r.Header.Values("Origin")) != 0
	var token string
	var ok bool
	if browser {
		token, ok = identityaccess.BrowserOwnerGrant(r.Header)
	} else {
		token, ok = identityaccess.Bearer(r.Header)
	}
	if !ok {
		return "", ErrUnauthorized
	}
	if !a.queryAllowed || r.URL.ForceQuery || r.URL.RawPath != "" || !publicid.Valid(r.PathValue("cityID")) {
		return "", ErrInvalidChange
	}
	if a.identity == nil || r.Context().Err() != nil {
		return "", ErrIdentityUnavailable
	}
	var actor VerifiedActor
	var err error
	if browser {
		resolver, ok := a.identity.(interface {
			ResolveBrowserOwnerGrant(context.Context, string, string) (VerifiedActor, error)
		})
		if !ok {
			return "", ErrIdentityUnavailable
		}
		actor, err = resolver.ResolveBrowserOwnerGrant(r.Context(), token, a.operation)
	} else {
		actor, err = a.identity.ResolveCurrentSession(r.Context(), token)
	}
	switch {
	case errors.Is(err, ErrIdentityUnavailable):
		return "", ErrIdentityUnavailable
	case errors.Is(err, ErrForbidden):
		return "", ErrForbidden
	case err != nil || !identityaccess.ValidActorID(actor.Subject):
		return "", ErrUnauthorized
	case actor.Role != OperatorRole:
		return "", ErrForbidden
	}
	// Browser grants already require the current exact platform_policies
	// permission at Identity. Native credentials still need that decision.
	if !browser {
		if err = a.identity.RequireOperatorPermission(r.Context(), token, actor.Subject, "platform_policies"); err != nil {
			switch {
			case errors.Is(err, ErrIdentityUnavailable):
				return "", ErrIdentityUnavailable
			case errors.Is(err, ErrUnauthorized):
				return "", ErrUnauthorized
			default:
				return "", ErrForbidden
			}
		}
	}
	if r.Method == http.MethodGet && (r.ContentLength != 0 || len(r.TransferEncoding) != 0) {
		return "", ErrInvalidChange
	}
	if r.Context().Err() != nil {
		return "", ErrIdentityUnavailable
	}
	return actor.Subject, nil
}
