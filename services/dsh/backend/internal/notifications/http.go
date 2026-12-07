package notifications

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

const InboxPath = "/v1/actors/me/notifications"

type Identity interface {
	ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error)
}
type Store interface {
	List(context.Context, identityaccess.VerifiedActor, string, bool) (Page, error)
	MarkRead(context.Context, identityaccess.VerifiedActor, string, func(context.Context) error) (Receipt, error)
}
type Handler struct {
	identity Identity
	store    Store
}

func NewHandler(identity Identity, store Store) *Handler {
	return &Handler{identity: identity, store: store}
}

func route(path string) (method, id string) {
	if path == InboxPath {
		return http.MethodGet, ""
	}
	prefix := InboxPath + "/"
	if strings.HasPrefix(path, prefix) && strings.HasSuffix(path, "/read") {
		id = strings.TrimSuffix(strings.TrimPrefix(path, prefix), "/read")
		if validID(id) {
			return http.MethodPost, id
		}
	}
	return "", ""
}

func (h *Handler) available() bool {
	return h != nil && h.identity != nil && h.store != nil
}

func (h *Handler) AllowsMethod(r *http.Request, method string) bool {
	expected, _ := route(r.URL.Path)
	return h.available() && r.URL.RawPath == "" && expected != "" && method == expected
}

func fail(w http.ResponseWriter, status int, code string) {
	if status == http.StatusUnauthorized {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	jsonwire.WriteJSON(w, status, map[string]string{"error": code}, jsonwire.ErrorResponse)
}

func actorFor(ctx context.Context, resolve func(context.Context, string) (identityaccess.VerifiedActor, error), bearer string) (identityaccess.VerifiedActor, error) {
	if ctx.Err() != nil {
		return identityaccess.VerifiedActor{}, ErrUnavailable
	}
	a, err := resolve(ctx, bearer)
	if ctx.Err() != nil {
		return identityaccess.VerifiedActor{}, ErrUnavailable
	}
	if err != nil {
		return identityaccess.VerifiedActor{}, err
	}
	if !identityaccess.ValidActorID(a.Subject) {
		return identityaccess.VerifiedActor{}, ErrUnavailable
	}
	switch a.Role {
	case identityaccess.CustomerRole, identityaccess.CaptainRole:
		return a, nil
	case identityaccess.OperatorRole, identityaccess.MerchantRole:
		return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
	default:
		return identityaccess.VerifiedActor{}, ErrUnavailable
	}
}

func identityFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, identityaccess.ErrUnauthorized):
		fail(w, http.StatusUnauthorized, "UNAUTHORIZED")
	case errors.Is(err, identityaccess.ErrForbidden):
		fail(w, http.StatusForbidden, "FORBIDDEN")
	default:
		fail(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	}
}

func inboxQuery(raw string) (after string, includeOrders, valid bool) {
	if raw == "" {
		return "", false, true
	}
	if len(raw) > 128 {
		return "", false, false
	}
	q, err := url.ParseQuery(raw)
	if err != nil {
		return "", false, false
	}
	for key, items := range q {
		if len(items) != 1 {
			return "", false, false
		}
		switch {
		case key == "after" && validID(items[0]):
			after = items[0]
		case key == "includeOrderReadiness" && items[0] == "1":
			includeOrders = true
		default:
			return "", false, false
		}
	}
	return after, includeOrders, true
}

func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	method, id := route(r.URL.Path)
	if method == "" || r.URL.RawPath != "" {
		fail(w, http.StatusNotFound, "NOT_FOUND")
		return
	}
	w.Header().Set("Allow", method)
	if r.Method != method {
		fail(w, http.StatusMethodNotAllowed, "METHOD_NOT_ALLOWED")
		return
	}
	if !h.available() {
		fail(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		return
	}
	// Both operations are bodyless. DSH's representation owner rejects
	// hidden bodies, trailers, encoding and other non-admitted metadata.
	after, includeOrders, ok := inboxQuery(r.URL.RawQuery)
	if !ok || r.URL.ForceQuery || (id != "" && r.URL.RawQuery != "") || !jsonwire.ReadEmpty(r) {
		fail(w, http.StatusBadRequest, "INVALID_REQUEST")
		return
	}
	bearer, ok := identityaccess.Bearer(r.Header)
	resolve := h.identity.ResolveCurrentSession
	if !ok {
		if grant, admitted := identityaccess.BrowserOwnerGrant(r.Header); admitted {
			if owner, supported := h.identity.(interface {
				ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
			}); supported {
				operation := "listCurrentActorNotifications"
				if id != "" {
					operation = "markCurrentActorNotificationRead"
				}
				bearer, ok = grant, true
				resolve = func(ctx context.Context, credential string) (identityaccess.VerifiedActor, error) {
					return owner.ResolveBrowserOwnerGrant(ctx, credential, operation)
				}
			}
		}
	}
	if !ok {
		fail(w, http.StatusUnauthorized, "UNAUTHORIZED")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	actor, err := actorFor(ctx, resolve, bearer)
	if err != nil {
		identityFailure(w, err)
		return
	}
	// Reuse the same resolved route credential for every observation.
	// A replacement principal is not the originally admitted recipient.
	confirmRecipient := func(ctx context.Context) error {
		current, err := actorFor(ctx, resolve, bearer)
		if err != nil {
			return err
		}
		if current != actor {
			return identityaccess.ErrForbidden
		}
		return nil
	}
	var value any
	if id == "" {
		value, err = h.store.List(ctx, actor, after, includeOrders)
	} else {
		value, err = h.store.MarkRead(ctx, actor, id, confirmRecipient)
	}
	// An authority rejection inside the owner transaction is known to
	// precede commit. It must not be described as a committed/unknown
	// operation, and it must never publish an acknowledgement receipt.
	var denied *recipientAuthorityError
	if errors.As(err, &denied) {
		identityFailure(w, denied.cause)
		return
	}

	// Every private result, including absence, requires a fresh observation.
	// An acknowledgement may already be durable at this boundary.
	if verifyErr := confirmRecipient(ctx); verifyErr != nil {
		if id != "" && !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrNotFound) {
			fail(w, http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN")
		} else {
			identityFailure(w, verifyErr)
		}
		return
	}
	if err != nil {
		switch {
		case errors.Is(err, ErrInvalid):
			fail(w, http.StatusBadRequest, "INVALID_REQUEST")
		case errors.Is(err, ErrNotFound):
			fail(w, http.StatusNotFound, "NOT_FOUND")
		case id != "":
			fail(w, http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN")
		default:
			fail(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
		}
		return
	}
	if id == "" {
		page, ok := value.(Page)
		if !ok || !page.validFor(actor, after, includeOrders) {
			fail(w, http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
			return
		}
	} else {
		receipt, ok := value.(Receipt)
		if !ok || receipt.ActorID != actor.Subject || receipt.ID != id || !receipt.Read {
			fail(w, http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN")
			return
		}
	}
	jsonwire.WriteJSON(w, http.StatusOK, value, jsonwire.ErrorResponse)
}
