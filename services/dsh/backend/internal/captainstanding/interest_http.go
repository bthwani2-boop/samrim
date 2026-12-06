package captainstanding

import (
	"context"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

type interestWindow struct {
	start time.Time
	count int
}
type interestLimiter struct {
	sync.Mutex
	windows map[string]interestWindow
}

func (l *interestLimiter) allow(remote string) bool {
	address, _, err := net.SplitHostPort(remote)
	if err != nil {
		address = remote
	}
	now := time.Now()
	l.Lock()
	defer l.Unlock()
	if l.windows == nil {
		l.windows = make(map[string]interestWindow)
	}
	slot, exists := l.windows[address]
	if !exists || now.Sub(slot.start) >= 10*time.Minute {
		if len(l.windows) >= 4096 {
			for key, value := range l.windows {
				if now.Sub(value.start) >= 10*time.Minute {
					delete(l.windows, key)
				}
			}
			if len(l.windows) >= 4096 {
				return false
			}
		}
		slot = interestWindow{start: now}
	}
	if slot.count >= 120 {
		return false
	}
	slot.count++
	l.windows[address] = slot
	return true
}

type interestHTTPHandler struct {
	service *InterestService
	limiter interestLimiter
}

func NewInterestHTTPHandler(service *InterestService) http.Handler {
	return &interestHTTPHandler{service: service}
}

// A legal submission contains at most 480 free-text Unicode scalars.
// Even twelve-byte JSON surrogate-pair escapes (5760 bytes), fully escaped
// fixed field names and bounded values fit in this transport envelope.
const maxInterestSubmissionBytes = 8192

// A legal city may occupy 80 four-byte scalars (960 percent-encoded bytes).
// All five names and bounded values, even fully escaped, fit within 1170
// bytes including separators. Bound the raw request before decoding without
// excluding a valid first page or its continuation.
const maxInterestQueryBytes = 2048

func interestFilter(raw string) (InterestFilter, error) {
	if len(raw) > maxInterestQueryBytes {
		return InterestFilter{}, ErrInvalidChange
	}
	values, err := url.ParseQuery(raw)
	if err != nil {
		return InterestFilter{}, ErrInvalidChange
	}
	filter := InterestFilter{Limit: 20}
	for key, list := range values {
		if len(list) != 1 || list[0] == "" {
			return InterestFilter{}, ErrInvalidChange
		}
		value := list[0]
		switch key {
		case "limit":
			filter.Limit, err = strconv.Atoi(value)
			if err != nil || strconv.Itoa(filter.Limit) != value {
				return InterestFilter{}, ErrInvalidChange
			}
		case "before":
			filter.BeforeID, err = strconv.ParseInt(value, 10, 64)
			if err != nil || !validInterestID(filter.BeforeID) || strconv.FormatInt(filter.BeforeID, 10) != value {
				return InterestFilter{}, ErrInvalidChange
			}
		case "city":
			filter.City = value
		case "vehicle":
			filter.VehicleType = value
		case "contacted":
			if value != "true" && value != "false" {
				return InterestFilter{}, ErrInvalidChange
			}
			contacted := value == "true"
			filter.Contacted = &contacted
		default:
			return InterestFilter{}, ErrInvalidChange
		}
	}
	if !filter.valid() {
		return InterestFilter{}, ErrInvalidChange
	}
	return filter, nil
}

type interestRoute struct {
	method       string
	submit, list bool
	contactID    int64
}

// Resolve exact owner paths without performing any lookup or mutation.
func resolveInterestRoute(target *url.URL) (interestRoute, bool) {
	if target == nil || target.RawPath != "" {
		return interestRoute{}, false
	}
	path := target.Path
	switch path {
	case CaptainInterestPath:
		return interestRoute{method: http.MethodPost, submit: true}, true
	case OperatorCaptainInterestPath:
		return interestRoute{method: http.MethodGet, list: true}, true
	default:
		if !strings.HasPrefix(path, OperatorCaptainInterestPath+"/") || !strings.HasSuffix(path, "/contact") {
			return interestRoute{}, false
		}
		value := strings.TrimSuffix(strings.TrimPrefix(path, OperatorCaptainInterestPath+"/"), "/contact")
		id, err := strconv.ParseInt(value, 10, 64)
		if err != nil || !validInterestID(id) || strconv.FormatInt(id, 10) != value {
			id = 0
		}
		return interestRoute{method: http.MethodPatch, contactID: id}, true
	}
}

func (h *interestHTTPHandler) AllowsMethod(r *http.Request, method string) bool {
	route, ok := resolveInterestRoute(r.URL)
	return h != nil && h.service != nil && ok && route.method == method &&
		(route.submit || route.list || route.contactID > 0)
}

func (h *interestHTTPHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	if h == nil || h.service == nil {
		errorReply(w, ErrOwnerUnavailable)
		return
	}
	route, ok := resolveInterestRoute(r.URL)
	if !ok {
		jsonwire.WriteJSON(w, http.StatusNotFound, map[string]string{"error": "NOT_FOUND"}, jsonwire.ErrorResponse)
		return
	}
	isSubmit, isList, expected := route.submit, route.list, route.method
	w.Header().Set("Allow", expected)
	if r.Method != expected {
		jsonwire.WriteJSON(w, http.StatusMethodNotAllowed, map[string]string{"error": "METHOD_NOT_ALLOWED"}, jsonwire.ErrorResponse)
		return
	}
	if (!isList && (r.URL.RawQuery != "" || r.URL.ForceQuery)) || (isList && !jsonwire.ReadEmpty(r)) {
		errorReply(w, ErrInvalidChange)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	if isSubmit {
		if !h.limiter.allow(r.RemoteAddr) {
			jsonwire.WriteJSON(w, http.StatusTooManyRequests, map[string]string{"error": "RATE_LIMITED"}, jsonwire.ErrorResponse)
			return
		}
		var in InterestSubmission
		if jsonwire.DecodeObject(w, r, maxInterestSubmissionBytes, &in,
			"name", "phone", "city", "district", "vehicleType", "phoneType", "experienced") != nil {
			errorReply(w, ErrInvalidChange)
			return
		}
		if err := h.service.Submit(ctx, in); err != nil {
			errorReply(w, err)
			return
		}
		// Identical acknowledgment for new and duplicate phone numbers. No
		// status, applicant ID, approval or account is returned.
		jsonwire.WriteJSON(w, http.StatusAccepted, map[string]bool{"received": true}, jsonwire.ErrorResponse)
		return
	}
	if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
		errorReply(w, ErrForbidden)
		return
	}
	bearer, ok := identityaccess.Bearer(r.Header)
	operation := ""
	if len(r.Header.Values("Origin")) != 0 {
		bearer, ok = identityaccess.BrowserOwnerGrant(r.Header)
		if isList {
			operation = "listOperatorCaptainInterest"
		} else {
			operation = "markOperatorCaptainInterestContacted"
		}
	}
	if !ok {
		errorReply(w, ErrUnauthorized)
		return
	}
	if isList {
		filter, err := interestFilter(r.URL.RawQuery)
		if err != nil {
			errorReply(w, err)
			return
		}
		page, err := h.service.list(ctx, bearer, filter, operation)
		if err != nil {
			errorReply(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, page, jsonwire.ErrorResponse)
		return
	}
	id := route.contactID
	if id == 0 {
		errorReply(w, ErrInvalidChange)
		return
	}
	var change struct {
		Contacted bool `json:"contacted"`
	}
	if jsonwire.DecodeObject(w, r, 64, &change, "contacted") != nil || !change.Contacted {
		errorReply(w, ErrInvalidChange)
		return
	}
	item, err := h.service.markContacted(ctx, bearer, id, operation)
	if err != nil {
		errorReply(w, err)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, item, jsonwire.ErrorResponse)
}
