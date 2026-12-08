package dispatch

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/lib/pq"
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

func writeError(w http.ResponseWriter, status int, code string) {
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	jsonwire.WriteJSON(w, status, map[string]string{"error": code}, jsonwire.ErrorResponse)
}

func writeSQLFailure(w http.ResponseWriter, err error) {
	var pqErr *pq.Error
	if errors.As(err, &pqErr) {
		switch string(pqErr.Code) {
		case "42501":
			writeError(w, http.StatusForbidden, "FORBIDDEN")
			return
		case "23505", "23514":
			writeError(w, http.StatusConflict, "DISPATCH_CONFLICT")
			return
		}
	}
	writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
}

func (h *HTTPHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if h == nil || h.verifier == nil || h.repo == nil {
		writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	if r.URL == nil || r.URL.RawPath != "" || r.URL.RawQuery != "" || r.URL.ForceQuery {
		writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	path := r.URL.Path
	switch {
	case path == CaptainActiveAssignmentPath:
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		if !jsonwire.ReadEmpty(r) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "getCurrentCaptainActiveAssignment")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		active, err := h.repo.ReadActiveAssignmentForCaptain(r.Context(), actorID)
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		var wire *activeAssignmentWire
		if active != nil {
			if active.CaptainActorID != actorID {
				writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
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
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		if !jsonwire.ReadEmpty(r) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "listCurrentCaptainDispatchOffers")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		offers, err := h.repo.ListOpenOffersForCaptain(r.Context(), actorID)
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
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
		if !idPattern.MatchString(offerID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body acceptBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "assignmentId", "operationId"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !idPattern.MatchString(body.AssignmentID) || !idPattern.MatchString(body.OperationID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "acceptCurrentCaptainDispatchOffer")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.AcceptOffer(r.Context(), offerID, actorID, body.AssignmentID, body.OperationID)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "ASSIGNED" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "offerId": offerID, "assignmentId": body.AssignmentID, "state": state,
		})

	case strings.HasPrefix(path, captainDispatchOffersPrefix) && strings.HasSuffix(path, "/decline"):
		offerID := strings.TrimSuffix(strings.TrimPrefix(path, captainDispatchOffersPrefix), "/decline")
		if !idPattern.MatchString(offerID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body declineBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "operationId"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !idPattern.MatchString(body.OperationID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "declineCurrentCaptainDispatchOffer")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.DeclineOffer(r.Context(), offerID, actorID, body.OperationID)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "DECLINED" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "offerId": offerID, "state": state,
		})

	default:
		writeError(w, http.StatusNotFound, "NOT_FOUND")
	}
}

func writeAuthStatus(w http.ResponseWriter, status int) {
	switch status {
	case http.StatusUnauthorized:
		writeError(w, http.StatusUnauthorized, "UNAUTHORIZED")
	case http.StatusForbidden:
		writeError(w, http.StatusForbidden, "FORBIDDEN")
	default:
		writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	}
}
