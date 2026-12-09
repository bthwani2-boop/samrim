package dispatch

import (
	"context"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"net/http"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

const (
	CaptainActiveAssignmentPath = "/v1/captains/me/active-assignment"
	CaptainDispatchOffersPath   = "/v1/captains/me/dispatch-offers"
	captainDispatchOffersPrefix = "/v1/captains/me/dispatch-offers/"
)

// CaptainVerifier authenticates the current Captain bearer or operation-scoped browser grant.
type CaptainVerifier interface {
	VerifyCaptain(ctx context.Context, r *http.Request, operation string) (actorID string, status int)
}

// Repository abstracts the canonical DSH dispatch owner persistence.
type Repository interface {
	ReadActiveAssignmentForCaptain(ctx context.Context, captainActorID string) (*ActiveAssignment, error)
	ListOpenOffersForCaptain(ctx context.Context, captainActorID string) ([]OpenOffer, error)
	AcceptOffer(ctx context.Context, offerID, captainActorID, assignmentID, operationID string) (string, error)
	DeclineOffer(ctx context.Context, offerID, captainActorID, operationID string) (string, error)
}

type HTTPHandler struct {
	verifier CaptainVerifier
	repo     Repository
}

func NewHTTPHandler(verifier CaptainVerifier, repo Repository) http.Handler {
	return &HTTPHandler{verifier: verifier, repo: repo}
}

type activeAssignmentWire struct {
	AssignmentID      string  `json:"assignmentId"`
	OrderID           string  `json:"orderId"`
	OfferID           *string `json:"offerId"`
	AssignedByActorID string  `json:"assignedByActorId"`
	AssignedAt        string  `json:"assignedAt"`
}

type offerWire struct {
	OfferID            string `json:"offerId"`
	OrderID            string `json:"orderId"`
	CoarseDeliveryArea string `json:"coarseDeliveryArea"`
	OfferedAt          string `json:"offeredAt"`
	ExpiresAt          string `json:"expiresAt"`
}

type acceptBody struct {
	AssignmentID string `json:"assignmentId"`
	OperationID  string `json:"operationId"`
}

type declineBody struct {
	OperationID string `json:"operationId"`
}

func (h *HTTPHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if h == nil || h.verifier == nil || h.repo == nil {
		jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	if r.URL == nil || r.URL.RawPath != "" || r.URL.RawQuery != "" || r.URL.ForceQuery {
		jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	path := r.URL.Path
	switch {
	case path == CaptainActiveAssignmentPath:
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			jsonwire.WriteOwnerError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		if !jsonwire.ReadEmpty(r) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "getCurrentCaptainActiveAssignment")
		if status != http.StatusOK || !identityaccess.ValidActorID(actorID) {
			jsonwire.WriteOwnerAuthStatus(w, status)
			return
		}
		active, err := h.repo.ReadActiveAssignmentForCaptain(r.Context(), actorID)
		if err != nil {
			jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		var wire *activeAssignmentWire
		if active != nil {
			if active.CaptainActorID != actorID {
				jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
				return
			}
			wire = &activeAssignmentWire{
				AssignmentID:      active.AssignmentID,
				OrderID:           active.OrderID,
				OfferID:           active.OfferID,
				AssignedByActorID: active.AssignedByActorID,
				AssignedAt:        active.AssignedAt.UTC().Format(time.RFC3339Nano),
			}
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]any{"actorId": actorID, "assignment": wire})

	case path == CaptainDispatchOffersPath:
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			jsonwire.WriteOwnerError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		if !jsonwire.ReadEmpty(r) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "listCurrentCaptainDispatchOffers")
		if status != http.StatusOK || !identityaccess.ValidActorID(actorID) {
			jsonwire.WriteOwnerAuthStatus(w, status)
			return
		}
		offers, err := h.repo.ListOpenOffersForCaptain(r.Context(), actorID)
		if err != nil {
			jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		items := make([]offerWire, 0, len(offers))
		for _, o := range offers {
			items = append(items, offerWire{
				OfferID:            o.OfferID,
				OrderID:            o.OrderID,
				CoarseDeliveryArea: o.CoarseDeliveryArea,
				OfferedAt:          o.OfferedAt.UTC().Format(time.RFC3339Nano),
				ExpiresAt:          o.ExpiresAt.UTC().Format(time.RFC3339Nano),
			})
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]any{"actorId": actorID, "items": items})

	case strings.HasPrefix(path, captainDispatchOffersPrefix) && strings.HasSuffix(path, "/accept"):
		offerID := strings.TrimSuffix(strings.TrimPrefix(path, captainDispatchOffersPrefix), "/accept")
		if !publicid.ValidFulfillmentReference(offerID) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			jsonwire.WriteOwnerError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body acceptBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "assignmentId", "operationId"); err != nil {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !publicid.ValidFulfillmentReference(body.AssignmentID) || !publicid.ValidOperation(body.OperationID) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "acceptCurrentCaptainDispatchOffer")
		if status != http.StatusOK || !identityaccess.ValidActorID(actorID) {
			jsonwire.WriteOwnerAuthStatus(w, status)
			return
		}
		state, err := h.repo.AcceptOffer(r.Context(), offerID, actorID, body.AssignmentID, body.OperationID)
		if err != nil {
			jsonwire.WriteOwnerCommandFailure(w, err, "DISPATCH_CONFLICT")
			return
		}
		if state != "ASSIGNED" && state != "REPLAYED" {
			jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "offerId": offerID, "assignmentId": body.AssignmentID, "state": state,
		})

	case strings.HasPrefix(path, captainDispatchOffersPrefix) && strings.HasSuffix(path, "/decline"):
		offerID := strings.TrimSuffix(strings.TrimPrefix(path, captainDispatchOffersPrefix), "/decline")
		if !publicid.ValidFulfillmentReference(offerID) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			jsonwire.WriteOwnerError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body declineBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "operationId"); err != nil {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !publicid.ValidOperation(body.OperationID) {
			jsonwire.WriteOwnerError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "declineCurrentCaptainDispatchOffer")
		if status != http.StatusOK || !identityaccess.ValidActorID(actorID) {
			jsonwire.WriteOwnerAuthStatus(w, status)
			return
		}
		state, err := h.repo.DeclineOffer(r.Context(), offerID, actorID, body.OperationID)
		if err != nil {
			jsonwire.WriteOwnerCommandFailure(w, err, "DISPATCH_CONFLICT")
			return
		}
		if state != "DECLINED" && state != "REPLAYED" {
			jsonwire.WriteOwnerError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "offerId": offerID, "state": state,
		})

	default:
		jsonwire.WriteOwnerError(w, http.StatusNotFound, "NOT_FOUND")
	}
}
