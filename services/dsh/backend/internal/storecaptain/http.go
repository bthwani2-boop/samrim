package storecaptain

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
	storesPrefix                = "/v1/stores/"
	captainStoreInvitationsPath = "/v1/captains/me/store-invitations"
	captainStoreInvitationsPref = "/v1/captains/me/store-invitations/"
	captainStoreMembershipsPath = "/v1/captains/me/store-memberships"
	captainStoreMembershipsPref = "/v1/captains/me/store-memberships/"
)

// AccessVerifier authenticates Merchant or Captain Identity credentials for a specific DSH operation.
type AccessVerifier interface {
	VerifyMerchant(ctx context.Context, r *http.Request, operation string) (actorID string, status int)
	VerifyCaptain(ctx context.Context, r *http.Request, operation string) (actorID string, status int)
}

// Repository abstracts canonical DSH Store-affiliated Captain membership SQL persistence.
type Repository interface {
	Invite(ctx context.Context, invitationID, storeID, captainActorID, invitedBy, operationID, labelName string, expiresAt time.Time) (string, error)
	ListOpenInvitationsForCaptain(ctx context.Context, captainActorID string) ([]OpenInvitation, error)
	AcceptInvitation(ctx context.Context, invitationID, captainActorID, operationID string) (string, error)
	DeclineInvitation(ctx context.Context, invitationID, captainActorID, operationID string) (string, error)
	ListActiveMembershipsForCaptain(ctx context.Context, captainActorID string) ([]Membership, error)
	ChangeMembership(ctx context.Context, storeID, captainActorID string, expectedVersion int64, newStatus, actingActorID, operationID, reason string) (string, error)
}

type HTTPHandler struct {
	verifier AccessVerifier
	repo     Repository
}

func NewHTTPHandler(verifier AccessVerifier, repo Repository) http.Handler {
	return &HTTPHandler{verifier: verifier, repo: repo}
}

type inviteBody struct {
	InvitationID   string `json:"invitationId"`
	CaptainActorID string `json:"captainActorId"`
	OperationID    string `json:"operationId"`
	LabelName      string `json:"labelName"`
	ExpiresAt      string `json:"expiresAt"`
}

type decisionBody struct {
	OperationID string `json:"operationId"`
}

type leaveBody struct {
	ExpectedVersion int64  `json:"expectedVersion"`
	OperationID     string `json:"operationId"`
	Reason          string `json:"reason"`
}

type changeMembershipBody struct {
	ExpectedVersion int64  `json:"expectedVersion"`
	NewStatus       string `json:"newStatus"`
	OperationID     string `json:"operationId"`
	Reason          string `json:"reason"`
}

type invitationWire struct {
	InvitationID     string `json:"invitationId"`
	StoreID          string `json:"storeId"`
	InvitedByActorID string `json:"invitedByActorId"`
	LabelName        string `json:"labelName"`
	InvitedAt        string `json:"invitedAt"`
	ExpiresAt        string `json:"expiresAt"`
}

type membershipWire struct {
	StoreID            string `json:"storeId"`
	CaptainActorID     string `json:"captainActorId"`
	Status             string `json:"status"`
	Version            int64  `json:"version"`
	SourceInvitationID string `json:"sourceInvitationId"`
	UpdatedAt          string `json:"updatedAt"`
}

func writeError(w http.ResponseWriter, status int, code string) {
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	jsonwire.WriteJSON(w, status, map[string]string{"error": code}, jsonwire.ErrorResponse)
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

func writeSQLFailure(w http.ResponseWriter, err error) {
	if errors.Is(err, errInvitationExpired) {
		writeError(w, http.StatusConflict, "MEMBERSHIP_CONFLICT")
		return
	}
	var pqErr *pq.Error
	if errors.As(err, &pqErr) {
		switch string(pqErr.Code) {
		case "42501":
			writeError(w, http.StatusForbidden, "FORBIDDEN")
			return
		case "23505", "23514":
			writeError(w, http.StatusConflict, "MEMBERSHIP_CONFLICT")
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
	case strings.HasPrefix(path, storesPrefix) && strings.HasSuffix(path, "/captain-invitations"):
		storeID := strings.TrimSuffix(strings.TrimPrefix(path, storesPrefix), "/captain-invitations")
		if !storePattern.MatchString(storeID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body inviteBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "invitationId", "captainActorId", "operationId", "labelName", "expiresAt"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		expiresAt, err := time.Parse(time.RFC3339Nano, body.ExpiresAt)
		if err != nil || !idPattern.MatchString(body.InvitationID) || !validActorID(body.CaptainActorID) ||
			!idPattern.MatchString(body.OperationID) || !validTrimmedText(body.LabelName, 2, 100) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyMerchant(r.Context(), r, "inviteMerchantStoreCaptain")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.Invite(r.Context(), body.InvitationID, storeID, body.CaptainActorID, actorID, body.OperationID, body.LabelName, expiresAt.UTC())
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "INVITED" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "storeId": storeID, "invitationId": body.InvitationID, "captainActorId": body.CaptainActorID, "state": state,
		})

	case path == captainStoreInvitationsPath:
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		if !jsonwire.ReadEmpty(r) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "listCurrentCaptainStoreInvitations")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		invs, err := h.repo.ListOpenInvitationsForCaptain(r.Context(), actorID)
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		items := make([]invitationWire, 0, len(invs))
		for _, inv := range invs {
			items = append(items, invitationWire{
				InvitationID:     inv.InvitationID,
				StoreID:          inv.StoreID,
				InvitedByActorID: inv.InvitedByActorID,
				LabelName:        inv.LabelName,
				InvitedAt:        inv.InvitedAt.UTC().Format(time.RFC3339Nano),
				ExpiresAt:        inv.ExpiresAt.UTC().Format(time.RFC3339Nano),
			})
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]any{"actorId": actorID, "items": items})

	case strings.HasPrefix(path, captainStoreInvitationsPref) && strings.HasSuffix(path, "/accept"):
		invID := strings.TrimSuffix(strings.TrimPrefix(path, captainStoreInvitationsPref), "/accept")
		if !idPattern.MatchString(invID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body decisionBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "operationId"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !idPattern.MatchString(body.OperationID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "acceptCurrentCaptainStoreInvitation")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.AcceptInvitation(r.Context(), invID, actorID, body.OperationID)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "ACCEPTED" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "invitationId": invID, "state": state,
		})

	case strings.HasPrefix(path, captainStoreInvitationsPref) && strings.HasSuffix(path, "/decline"):
		invID := strings.TrimSuffix(strings.TrimPrefix(path, captainStoreInvitationsPref), "/decline")
		if !idPattern.MatchString(invID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body decisionBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "operationId"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if !idPattern.MatchString(body.OperationID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "declineCurrentCaptainStoreInvitation")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.DeclineInvitation(r.Context(), invID, actorID, body.OperationID)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "DECLINED" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "invitationId": invID, "state": state,
		})

	case path == captainStoreMembershipsPath:
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		if !jsonwire.ReadEmpty(r) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "listCurrentCaptainStoreMemberships")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		memberships, err := h.repo.ListActiveMembershipsForCaptain(r.Context(), actorID)
		if err != nil {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		items := make([]membershipWire, 0, len(memberships))
		for _, m := range memberships {
			items = append(items, membershipWire{
				StoreID:            m.StoreID,
				CaptainActorID:     m.CaptainActorID,
				Status:             m.Status,
				Version:            m.Version,
				SourceInvitationID: m.SourceInvitationID,
				UpdatedAt:          m.UpdatedAt.UTC().Format(time.RFC3339Nano),
			})
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]any{"actorId": actorID, "items": items})

	case strings.HasPrefix(path, captainStoreMembershipsPref) && strings.HasSuffix(path, "/leave"):
		storeID := strings.TrimSuffix(strings.TrimPrefix(path, captainStoreMembershipsPref), "/leave")
		if !storePattern.MatchString(storeID) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body leaveBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "expectedVersion", "operationId", "reason"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if body.ExpectedVersion < 1 || body.ExpectedVersion >= maxVersion ||
			!idPattern.MatchString(body.OperationID) || !validTrimmedText(body.Reason, 1, 300) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyCaptain(r.Context(), r, "leaveCurrentCaptainStoreMembership")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.ChangeMembership(r.Context(), storeID, actorID, body.ExpectedVersion, "LEFT", actorID, body.OperationID, body.Reason)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "LEFT" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "storeId": storeID, "status": "LEFT", "state": state,
		})

	case strings.HasPrefix(path, storesPrefix) && strings.Contains(path, "/captain-memberships/"):
		rest := strings.TrimPrefix(path, storesPrefix)
		parts := strings.Split(rest, "/captain-memberships/")
		if len(parts) != 2 || strings.Contains(parts[0], "/") || strings.Contains(parts[1], "/") {
			writeError(w, http.StatusNotFound, "NOT_FOUND")
			return
		}
		storeID, captainActorID := parts[0], parts[1]
		if !storePattern.MatchString(storeID) || !validActorID(captainActorID) || captainActorID == "." || captainActorID == ".." || strings.ContainsAny(captainActorID, `/\`) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if r.Method != http.MethodPatch {
			w.Header().Set("Allow", http.MethodPatch)
			writeError(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
			return
		}
		var body changeMembershipBody
		if err := jsonwire.DecodeObject(w, r, 4096, &body, "expectedVersion", "newStatus", "operationId", "reason"); err != nil {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		if body.ExpectedVersion < 1 || body.ExpectedVersion >= maxVersion ||
			(body.NewStatus != "ACTIVE" && body.NewStatus != "SUSPENDED" && body.NewStatus != "REMOVED") ||
			!idPattern.MatchString(body.OperationID) || !validTrimmedText(body.Reason, 1, 300) {
			writeError(w, http.StatusBadRequest, "INVALID_REQUEST")
			return
		}
		actorID, status := h.verifier.VerifyMerchant(r.Context(), r, "changeMerchantStoreCaptainMembership")
		if status != http.StatusOK || !validActorID(actorID) {
			writeAuthStatus(w, status)
			return
		}
		state, err := h.repo.ChangeMembership(r.Context(), storeID, captainActorID, body.ExpectedVersion, body.NewStatus, actorID, body.OperationID, body.Reason)
		if err != nil {
			writeSQLFailure(w, err)
			return
		}
		if state != "ACTIVE" && state != "SUSPENDED" && state != "REMOVED" && state != "REPLAYED" {
			writeError(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{
			"actorId": actorID, "storeId": storeID, "captainActorId": captainActorID, "newStatus": body.NewStatus, "state": state,
		})

	default:
		writeError(w, http.StatusNotFound, "NOT_FOUND")
	}
}
