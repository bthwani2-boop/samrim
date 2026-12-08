package main

import (
	"context"
	"database/sql"
	"errors"
	"net/http"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/dispatch"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/fulfillment"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storecaptain"
)

type fulfillmentIdentity interface {
	ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error)
	ResolveBrowserOwnerGrant(ctx context.Context, token, operation string) (identityaccess.VerifiedActor, error)
}

// roleAccessVerifier adapts DSH's canonical IdentitySessionHTTP to the role-bound
// Captain and Merchant verifier interfaces of dispatch, fulfillment, and storecaptain.
type roleAccessVerifier struct {
	identity fulfillmentIdentity
}

func (v roleAccessVerifier) verifyRole(ctx context.Context, r *http.Request, operation string, expected identityaccess.ActorRole) (string, int) {
	if v.identity == nil || r == nil {
		return "", http.StatusServiceUnavailable
	}
	var (
		actor identityaccess.VerifiedActor
		err   error
	)
	if token, ok := identityaccess.Bearer(r.Header); ok {
		actor, err = v.identity.ResolveCurrentSession(ctx, token)
	} else if grant, ok := identityaccess.BrowserOwnerGrant(r.Header); ok {
		actor, err = v.identity.ResolveBrowserOwnerGrant(ctx, grant, operation)
	} else {
		return "", http.StatusUnauthorized
	}
	if err != nil {
		switch {
		case errors.Is(err, identityaccess.ErrUnauthorized):
			return "", http.StatusUnauthorized
		case errors.Is(err, identityaccess.ErrForbidden):
			return "", http.StatusForbidden
		default:
			return "", http.StatusServiceUnavailable
		}
	}
	if actor.Role != expected || !identityaccess.ValidActorID(actor.Subject) {
		return "", http.StatusForbidden
	}
	return actor.Subject, http.StatusOK
}

func (v roleAccessVerifier) VerifyCaptain(ctx context.Context, r *http.Request, operation string) (string, int) {
	return v.verifyRole(ctx, r, operation, identityaccess.CaptainRole)
}

func (v roleAccessVerifier) VerifyMerchant(ctx context.Context, r *http.Request, operation string) (string, int) {
	return v.verifyRole(ctx, r, operation, identityaccess.MerchantRole)
}

func mountCaptainFulfillmentRoutes(routes *http.ServeMux, db *sql.DB, schema string, identity fulfillmentIdentity) error {
	verifier := roleAccessVerifier{identity: identity}
	dispatchStore, err := dispatch.NewStore(db, schema)
	if err != nil {
		return err
	}
	dispatchHandler := dispatch.NewHTTPHandler(verifier, dispatchStore)
	routes.Handle("GET "+dispatch.CaptainActiveAssignmentPath, dispatchHandler)
	routes.Handle("GET "+dispatch.CaptainDispatchOffersPath, dispatchHandler)
	routes.Handle("POST "+dispatch.CaptainDispatchOffersPath+"/{offerID}/accept", dispatchHandler)
	routes.Handle("POST "+dispatch.CaptainDispatchOffersPath+"/{offerID}/decline", dispatchHandler)

	fulfillmentStore, err := fulfillment.NewStore(db, schema)
	if err != nil {
		return err
	}
	fulfillmentHandler := fulfillment.NewHTTPHandler(verifier, fulfillmentStore)
	routes.Handle("POST /v1/captains/me/assignments/{assignmentID}/pickup", fulfillmentHandler)
	routes.Handle("POST /v1/captains/me/assignments/{assignmentID}/delivery-outcome", fulfillmentHandler)

	membershipStore, err := storecaptain.NewStore(db, schema)
	if err != nil {
		return err
	}
	membershipHandler := storecaptain.NewHTTPHandler(verifier, membershipStore)
	routes.Handle("GET /v1/captains/me/store-invitations", membershipHandler)
	routes.Handle("POST /v1/captains/me/store-invitations/{invitationID}/accept", membershipHandler)
	routes.Handle("POST /v1/captains/me/store-invitations/{invitationID}/decline", membershipHandler)
	routes.Handle("GET /v1/captains/me/store-memberships", membershipHandler)
	routes.Handle("POST /v1/captains/me/store-memberships/{storeID}/leave", membershipHandler)
	return nil
}

func mountMerchantFulfillmentRoutes(routes *http.ServeMux, db *sql.DB, schema string, identity fulfillmentIdentity) error {
	verifier := roleAccessVerifier{identity: identity}
	fulfillmentStore, err := fulfillment.NewStore(db, schema)
	if err != nil {
		return err
	}
	fulfillmentHandler := fulfillment.NewHTTPHandler(verifier, fulfillmentStore)
	routes.Handle("POST /v1/stores/{storeID}/orders/{orderID}/handoff-confirmations", fulfillmentHandler)
	routes.Handle("POST /v1/stores/{storeID}/orders/{orderID}/customer-pickup", fulfillmentHandler)

	membershipStore, err := storecaptain.NewStore(db, schema)
	if err != nil {
		return err
	}
	membershipHandler := storecaptain.NewHTTPHandler(verifier, membershipStore)
	routes.Handle("POST /v1/stores/{storeID}/captain-invitations", membershipHandler)
	routes.Handle("PATCH /v1/stores/{storeID}/captain-memberships/{captainActorId}", membershipHandler)
	return nil
}
