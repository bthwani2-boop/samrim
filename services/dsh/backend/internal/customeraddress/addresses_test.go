package customeraddress

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestCustomerAddressEscapedRepresentation(t *testing.T) {
	escaped := strings.Repeat(`\ud83d\ude00`, 80)
	details := strings.Repeat(`\ud83d\ude00`, 300)
	body := []byte(`{"cityId":"sanaa","label":"` + escaped + `","details":"` + details + `","latitude":15.3,"longitude":44.2,"expectedVersion":0}`)
	for _, tc := range []struct {
		name string
		body []byte
		want bool
	}{
		{"full escaped text", body, true},
		{"exact wire ceiling", append(append([]byte{}, body...), bytes.Repeat([]byte(" "), 8192-len(body))...), true},
		{"over wire ceiling", append(append([]byte{}, body...), bytes.Repeat([]byte(" "), 8193-len(body))...), false},
		{"over decoded label", bytes.Replace(body, []byte(escaped), []byte(escaped+`\ud83d\ude00`), 1), false},
		{"invalid Unicode", bytes.Replace(body, []byte(`\ud83d\ude00`), []byte(`\ud800`), 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPut, "/v1/addresses/addr-00000000000000000000000000000001", bytes.NewReader(tc.body))
			r.Header.Set("Content-Type", "application/json")
			got, ok := decodeAddressChange(httptest.NewRecorder(), r)
			if ok != tc.want || ok && (got.Label != strings.Repeat("\U0001f600", 80) || got.Details != strings.Repeat("\U0001f600", 300)) {
				t.Fatalf("escaped address bytes=%d admitted=%v want=%v", len(tc.body), ok, tc.want)
			}
		})
	}
}

// A malformed address command has no authority or owner effect. The
// valid control proves that the fixture actually reaches Identity.
type addressAdmissionIdentity struct{ native, grant int }

func (i *addressAdmissionIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.native++
	return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
}
func (i *addressAdmissionIdentity) ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error) {
	i.grant++
	return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
}
func TestAddressCommandAdmitsRepresentationBeforeIdentity(t *testing.T) {
	const path = "/v1/addresses/addr-00000000000000000000000000000001"
	const good = `{"cityId":"sanaa","label":"Home","details":"Street","latitude":15.3,"longitude":44.2,"expectedVersion":0}`
	for _, auth := range []struct {
		name, token   string
		native, grant int
	}{
		{"anonymous", "", 0, 0}, {"native", strings.Repeat("A", 43), 1, 0}, {"grant", strings.Repeat("A", 91), 0, 1},
	} {
		t.Run(auth.name, func(t *testing.T) {
			identity := &addressAdmissionIdentity{}
			scope, err := customeraccess.New(&sql.DB{}, "dsh_test_address", identity)
			if err != nil {
				t.Fatal(err)
			}
			h, err := customeraccess.MountRoutes(http.NewServeMux(), Routes(scope))
			if err != nil {
				t.Fatal(err)
			}
			run := func(body, media string) int {
				r := httptest.NewRequest(http.MethodPut, path, strings.NewReader(body))
				r.Header.Set("Content-Type", media)
				if auth.token != "" {
					r.Header.Set("Authorization", "Bearer "+auth.token)
				}
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				return w.Code
			}
			for _, tc := range []struct{ name, body, media string }{
				{"empty", "", "application/json"},
				{"wrong-media", good, "text/plain"},
				{"missing-fields", "{}", "application/json"},
				{"foreign-actor", strings.Replace(good, "{", `{"actorId":"foreign",`, 1), "application/json"},
				{"duplicate", strings.Replace(good, "{", `{"cityId":"aden",`, 1), "application/json"},
				{"invalid-coordinate", strings.Replace(good, `"latitude":15.3`, `"latitude":91`, 1), "application/json"},
				{"version-overflow", strings.Replace(good, `"expectedVersion":0`, `"expectedVersion":9007199254740991`, 1), "application/json"},
				{"malformed-unicode", strings.Replace(good, "Home", `\ud800`, 1), "application/json"},
				{"trailing-object", good + "{}", "application/json"},
			} {
				if got := run(tc.body, tc.media); got != 400 || identity.native != 0 || identity.grant != 0 {
					t.Errorf("%s status=%d native=%d grant=%d", tc.name, got, identity.native, identity.grant)
				}
			}
			identity.native, identity.grant = 0, 0
			want := http.StatusServiceUnavailable
			if auth.token == "" {
				want = http.StatusUnauthorized
			}
			if got := run(good, "application/json"); got != want || identity.native != auth.native || identity.grant != auth.grant {
				t.Errorf("valid control status=%d native=%d grant=%d", got, identity.native, identity.grant)
			}
		})
	}
}

func TestCustomerAddressStrictBoundary(t *testing.T) {
	db, err := sql.Open("postgres", "postgres://synthetic@127.0.0.1:1/unused?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	scope, err := customeraccess.New(db, "dsh_test_addresses", &testfixture.CustomerSession{})
	if err != nil {
		t.Fatal(err)
	}
	h, err := customeraccess.MountRoutes(http.NewServeMux(), Routes(scope))
	if err != nil {
		t.Fatal(err)
	}
	good, _ := json.Marshal(testfixture.CustomerAddressInput())
	tests := []struct {
		method, path, actor string
		body                []byte
		status              int
	}{
		{"GET", "/v1/addresses", "", nil, 401},
		{"GET", "/v1/addresses", "merchant-a", nil, 403},
		{"GET", "/v1/addresses?actorId=customer-b", "customer-a", nil, 400},
		{"GET", "/v1/addresses?after=x&after=y", "customer-a", nil, 400},
		{"GET", "/v1/addresses?after=%ZZ", "customer-a", nil, 400},
		{"GET", "/v1/addresses/" + testfixture.CustomerAddressID, "", nil, 401},
		{"GET", "/v1/addresses/" + testfixture.CustomerAddressID, "merchant-a", nil, 403},
		{"GET", "/v1/addresses/bad", "customer-a", nil, 400},
		{"GET", "/v1/addresses/" + testfixture.CustomerAddressID + "?actorId=customer-b", "customer-a", nil, 400},
		{"GET", "/v1/addresses/" + testfixture.CustomerAddressID, "customer-a", good, 400},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, "", good, 401},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, "merchant-a", good, 403},
		{"PUT", "/v1/addresses/bad", "customer-a", good, 400},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID + "?actorId=customer-b", "customer-a", good, 400},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, "customer-a", []byte(strings.Replace(string(good), "{", `{"actorId":"customer-b",`, 1)), 400},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, "customer-a", []byte(strings.Replace(string(good), "{", `{"cityId":"aden",`, 1)), 400},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, "customer-a", []byte(strings.Replace(string(good), `"latitude":15.3`, `"latitude":91`, 1)), 400},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, "customer-a", []byte(strings.Replace(string(good), `"latitude":15.3,`, "", 1)), 400},
		{"PUT", "/v1/addresses/" + testfixture.CustomerAddressID, "customer-a", append(append([]byte{}, good...), []byte("{}")...), 400},
	}
	for _, tc := range tests {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, testfixture.CustomerRequest(tc.method, tc.path, tc.actor, tc.body))
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s: got %d want %d", tc.method, tc.path, w.Code, tc.status)
		}
	}
}
