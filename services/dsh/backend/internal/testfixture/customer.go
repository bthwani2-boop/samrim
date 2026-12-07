package testfixture

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
)

// CustomerSession is synthetic Identity evidence shared by Customer owner tests.
// It never issues real credentials or participates in serving runtime.
type CustomerSession struct {
	mu      sync.Mutex
	revoked bool
}

func (s *CustomerSession) ResolveCurrentSession(_ context.Context, token string) (identityaccess.VerifiedActor, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.revoked {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	switch token {
	case Bearer("customer-a"):
		return identityaccess.VerifiedActor{Subject: "customer-a", Role: identityaccess.CustomerRole}, nil
	case Bearer("customer-b"):
		return identityaccess.VerifiedActor{Subject: "customer-b", Role: identityaccess.CustomerRole}, nil
	case Bearer("merchant-a"):
		return identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, nil
	default:
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
}

func NewCustomerSession(revoked bool) *CustomerSession { return &CustomerSession{revoked: revoked} }

func (s *CustomerSession) SetRevoked(revoked bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.revoked = revoked
}

const CustomerAddressID = "addr-00000000000000000000000000000001"

func CustomerAddressInput() map[string]any {
	return map[string]any{"cityId": "sanaa", "label": "بيت", "details": "عنوان اختبار اصطناعي", "latitude": 15.3, "longitude": 44.2, "expectedVersion": 0}
}
func CustomerRequest(method, path, actor string, body []byte) *http.Request {
	r := httptest.NewRequest(method, path, bytes.NewReader(body))
	if actor != "" {
		r.Header.Set("Authorization", "Bearer "+Bearer(actor))
	}
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	return r
}

// Every favorite response is private, including errors. Check the complete
// public error envelope rather than treating a matching HTTP status as parity.
func FavoriteCall(t *testing.T, h http.Handler, method, suffix, actor, body string, status int, code string) map[string]any {
	t.Helper()
	r := httptest.NewRequest(method, "/v1/customers/me/favorite-stores"+suffix, strings.NewReader(body))
	if actor != "" {
		r.Header.Set("Authorization", "Bearer "+Bearer(actor))
	}
	r.Header.Set("X-Actor-ID", "foreign-customer")
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != status {
		t.Fatalf("Favorite HTTP %d expected %d: %s", w.Code, status, w.Body.String())
	}
	for name, want := range map[string]string{
		"Content-Type":           "application/json",
		"Cache-Control":          "no-store",
		"X-Content-Type-Options": "nosniff",
	} {
		if got := w.Header().Get(name); got != want {
			t.Fatalf("%s = %q, want %q", name, got, want)
		}
	}
	var value map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &value); err != nil || value == nil {
		t.Fatalf("invalid favorite response: %s (%v)", w.Body.Bytes(), err)
	}
	if code != "" && !reflect.DeepEqual(value, map[string]any{"error": code}) {
		t.Fatalf("favorite error = %v, want exactly %s", value, code)
	}
	return value
}

// Inject a failure only at an Identity verification boundary. SQL is real
// in the owner test; this adapter proves controlled failure, not live Identity.
type CustomerIdentityFailure struct {
	Delegate customeraccess.Identity
	FailAt   int
	Calls    int
}

func (f *CustomerIdentityFailure) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	f.Calls++
	if f.Calls == f.FailAt {
		return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
	}
	return f.Delegate.ResolveCurrentSession(ctx, token)
}
