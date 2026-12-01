package notifications

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

const InboxPath = "/v1/actors/me/notifications"

type Identity interface {
	ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error)
}
type Store interface {
	List(context.Context, string, string) (Page, error)
	MarkRead(context.Context, string, string) (Receipt, error)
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
func (h *Handler) AllowsMethod(r *http.Request, method string) bool {
	expected, _ := route(r.URL.Path)
	return h != nil && h.identity != nil && h.store != nil && r.URL.RawPath == "" && expected != "" && method == expected
}
func notificationReply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, code string) {
	if status == 401 {
		w.Header().Set("WWW-Authenticate", `Bearer realm="dsh"`)
	}
	notificationReply(w, status, map[string]string{"error": code})
}
func actorFor(ctx context.Context, identity Identity, bearer string) (identityaccess.VerifiedActor, error) {
	a, err := identity.ResolveCurrentSession(ctx, bearer)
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
		fail(w, 401, "UNAUTHORIZED")
	case errors.Is(err, identityaccess.ErrForbidden):
		fail(w, 403, "FORBIDDEN")
	default:
		fail(w, 503, "OWNER_UNAVAILABLE")
	}
}
func queryAfter(raw string, forced bool) (string, bool) {
	if raw == "" {
		return "", !forced
	}
	if len(raw) > 128 {
		return "", false
	}
	q, err := url.ParseQuery(raw)
	if err != nil || len(q) != 1 || len(q["after"]) != 1 || !validID(q.Get("after")) {
		return "", false
	}
	return q.Get("after"), true
}
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	method, id := route(r.URL.Path)
	if method == "" || r.URL.RawPath != "" {
		fail(w, 404, "NOT_FOUND")
		return
	}
	w.Header().Set("Allow", method)
	if r.Method != method {
		fail(w, 405, "METHOD_NOT_ALLOWED")
		return
	}
	if h == nil || h.identity == nil || h.store == nil {
		fail(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	after, ok := queryAfter(r.URL.RawQuery, r.URL.ForceQuery)
	if !ok || (id != "" && after != "") || r.ContentLength != 0 || len(r.TransferEncoding) != 0 || len(r.Header.Values("Content-Encoding")) != 0 {
		fail(w, 400, "INVALID_REQUEST")
		return
	}
	auth := r.Header.Values("Authorization")
	if len(auth) != 1 || !strings.HasPrefix(auth[0], "Bearer ") {
		fail(w, 401, "UNAUTHORIZED")
		return
	}
	bearer := strings.TrimPrefix(auth[0], "Bearer ")
	if bearer == "" || strings.ContainsAny(bearer, " \t\r\n") {
		fail(w, 401, "UNAUTHORIZED")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()
	actor, err := actorFor(ctx, h.identity, bearer)
	if err != nil {
		identityFailure(w, err)
		return
	}
	var value any
	if id == "" {
		value, err = h.store.List(ctx, actor.Subject, after)
	} else {
		value, err = h.store.MarkRead(ctx, actor.Subject, id)
	}
	// A response must not outlive its verified recipient. If a write was
	// attempted, lack of confirmation never means it did not commit.
	current, verifyErr := actorFor(ctx, h.identity, bearer)
	if verifyErr != nil || current != actor {
		if id != "" {
			fail(w, 503, "OPERATION_RESULT_UNKNOWN")
		} else if verifyErr != nil {
			identityFailure(w, verifyErr)
		} else {
			fail(w, 403, "FORBIDDEN")
		}
		return
	}
	if err != nil {
		switch {
		case errors.Is(err, ErrInvalid):
			fail(w, 400, "INVALID_REQUEST")
		case errors.Is(err, ErrNotFound):
			fail(w, 404, "NOT_FOUND")
		case id != "":
			fail(w, 503, "OPERATION_RESULT_UNKNOWN")
		default:
			fail(w, 503, "OWNER_UNAVAILABLE")
		}
		return
	}
	if id == "" {
		page, ok := value.(Page)
		if !ok || page.ActorID != actor.Subject || page.Items == nil {
			fail(w, 503, "OWNER_UNAVAILABLE")
			return
		}
	} else {
		receipt, ok := value.(Receipt)
		if !ok || receipt.ActorID != actor.Subject || receipt.ID != id || !receipt.Read {
			fail(w, 503, "OPERATION_RESULT_UNKNOWN")
			return
		}
	}
	notificationReply(w, 200, value)
}
