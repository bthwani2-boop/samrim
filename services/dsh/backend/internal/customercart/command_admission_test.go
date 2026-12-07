package customercart

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/customeraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

func TestCustomerCommandAdmission(t *testing.T) {
	handler, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, "dsh_test_commands", commandAdmissionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	const cart = `{"operationId":"cart-op-0001","expectedVersion":0,"lines":[{"offerId":"offer-a","quantity":2}]}`
	const address = `{"cityId":"sanaa","label":"بيت","details":"عنوان","latitude":15.3,"longitude":44.2,"expectedVersion":0}`
	const favorite = `{"favorite":false}`
	const checkout = `{"expectedCartVersion":1,"salesChannel":"DIRECT","recipientPurpose":"SELF","fulfillmentMode":"CUSTOMER_PICKUP"}`

	routes := []struct {
		name, method, path, body string
	}{
		{"cart", "PUT", "/v1/carts/store-a", cart},
		{"address", "PUT", "/v1/addresses/" + commandAdmissionAddressID, address},
		{"favorite", "PUT", "/v1/customers/me/favorite-stores/store-a", favorite},
		{"checkout", "POST", "/v1/carts/store-a/checkout-review", checkout},
		{"composition", "POST", "/v1/customers/me/multi-store-checkouts/compose-op-0001", `{"children":[{"storeId":"store-a","operationId":"checkout-op-0001"},{"storeId":"store-b","operationId":"checkout-op-0002"}]}`},
	}
	for _, route := range routes {
		t.Run(route.name, func(t *testing.T) {
			for _, tc := range []struct {
				name            string
				media, encoding []string
				origin, site    string
			}{
				{"duplicate media", []string{"application/json", "application/json"}, nil, "", ""},
				{"non-UTF8", []string{"application/json; charset=iso-8859-1"}, nil, "", ""},
				{"unexpected media parameter", []string{"application/json; profile=other"}, nil, "", ""},
				{"duplicate charset", []string{"application/json; charset=utf-8; charset=utf-8"}, nil, "", ""},
				{"extended charset", []string{"application/json; charset*=utf-8''utf-8"}, nil, "", ""},
				{"trailing separator", []string{"application/json;"}, nil, "", ""},
				{"ambiguous encoding", []string{"application/json"}, []string{"", "gzip"}, "", ""},
				{"cross origin", []string{"application/json"}, nil, "https://other.invalid", ""},
				{"cross site", []string{"application/json"}, nil, "", "cross-site"},
			} {
				t.Run(tc.name, func(t *testing.T) {
					req := httptest.NewRequest(route.method, route.path, strings.NewReader(route.body))
					for _, media := range tc.media {
						req.Header.Add("Content-Type", media)
					}
					for _, encoding := range tc.encoding {
						req.Header.Add("Content-Encoding", encoding)
					}
					if tc.origin != "" {
						req.Header.Set("Origin", tc.origin)
					}
					if tc.site != "" {
						req.Header.Set("Sec-Fetch-Site", tc.site)
					}
					w := httptest.NewRecorder()
					handler.ServeHTTP(w, req)
					if w.Code != http.StatusBadRequest {
						t.Fatalf("ambiguous envelope admitted: %d", w.Code)
					}
				})
			}
		})
	}
	for _, body := range []string{
		strings.Replace(cart, "{", `{"operationId":"cart-other-001",`, 1),
		strings.Replace(cart, "expectedVersion", "ExpectedVersion", 1),
		strings.Replace(cart, `"quantity":2`, `"quantity":1,"quantity":2`, 1),
		strings.Replace(cart, `"quantity":2`, `"Quantity":2`, 1),
		strings.Replace(cart, `"expectedVersion":0`, `"expectedVersion":9007199254740991`, 1),
	} {
		req := httptest.NewRequest("PUT", "/v1/carts/store-a", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 400 {
			t.Errorf("ambiguous cart command admitted: %d", w.Code)
		}
	}
	for _, body := range []string{
		strings.Replace(address, "بيت", `\ud800`, 1),
		strings.Replace(address, "عنوان", `\udfff`, 1),
	} {
		req := httptest.NewRequest("PUT", "/v1/addresses/"+commandAdmissionAddressID, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 400 {
			t.Error("malformed Unicode address admitted")
		}
	}
}

const commandAdmissionAddressID = "addr-00000000000000000000000000000001"

type commandAdmissionIdentity struct{}

func (commandAdmissionIdentity) ResolveCurrentSession(_ context.Context, _ string) (identityaccess.VerifiedActor, error) {
	return identityaccess.VerifiedActor{Subject: "customer-a", Role: identityaccess.CustomerRole}, nil
}

type actorAdmissionIdentity struct {
	subject string
}

func (i actorAdmissionIdentity) ResolveCurrentSession(_ context.Context, _ string) (identityaccess.VerifiedActor, error) {
	return identityaccess.VerifiedActor{Subject: i.subject, Role: identityaccess.CustomerRole}, nil
}

func TestCustomerActorAdmissionMatchesIdentityDomain(t *testing.T) {
	for _, tc := range []struct {
		name, id string
		admitted bool
	}{
		{"ASCII128", strings.Repeat("a", 128), true},
		{"ASCII129", strings.Repeat("a", 129), false},
		{"Arabic64", strings.Repeat("\u0639", 64), true},
		{"Arabic65", strings.Repeat("\u0639", 65), false},
		{"astral32", strings.Repeat("\U0001f600", 32), true},
		{"astral33", strings.Repeat("\U0001f600", 33), false},
		{"BOM", "\ufeffactor", true},
		{"interior space", "a b", true},
		{"empty", "", false},
		{"leading NBSP", "\u00a0actor", false},
		{"trailing EM space", "actor\u2003", false},
		{"C1 control", "a\u0085b", false},
		{"C0 control", "a\u001fb", false},
		{"NUL", "a\x00b", false},
		{"invalid UTF8", "a\xffb", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, err := customeraccess.New(&sql.DB{}, "dsh_test_commands", actorAdmissionIdentity{subject: tc.id})
			if err != nil {
				t.Fatal(err)
			}
			got, status := h.Actor(t.Context(), strings.Repeat("A", 43))
			want := http.StatusUnauthorized
			if tc.admitted {
				want = http.StatusOK
			}
			if status != want || (tc.admitted && got != tc.id) || (!tc.admitted && got != "") {
				t.Errorf("actor admission=%q status=%d want=%d", got, status, want)
			}
			if status = h.StillCurrent(t.Context(), strings.Repeat("A", 43), tc.id); status != want {
				t.Errorf("current actor admission status=%d want=%d", status, want)
			}
		})
	}
	h, err := customeraccess.New(&sql.DB{}, "dsh_test_commands", actorAdmissionIdentity{subject: "customer-a"})
	if err != nil {
		t.Fatal(err)
	}
	if status := h.StillCurrent(t.Context(), strings.Repeat("A", 43), "customer-b"); status != http.StatusUnauthorized {
		t.Fatal("changed actor admitted")
	}
}

func TestCustomerPrivateResponseContract(t *testing.T) {
	handler, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, "dsh_test_commands", commandAdmissionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	address := commandAdmissionAddressID
	for _, route := range []struct{ method, path, body string }{
		{"GET", "/v1/carts", ""},
		{"GET", "/v1/carts/store-a", ""},
		{"GET", "/v1/carts/store-a/merchandise-estimate?expectedVersion=0", ""},
		{"GET", "/v1/carts/store-a/serviceability?addressId=" + address, ""},
		{"POST", "/v1/carts/store-a/checkout-review", "{\"expectedCartVersion\":1,\"salesChannel\":\"DIRECT\",\"recipientPurpose\":\"SELF\",\"fulfillmentMode\":\"CUSTOMER_PICKUP\"}"},
		{"PUT", "/v1/carts/store-a", "{\"operationId\":\"cart-op-0001\",\"expectedVersion\":0,\"lines\":[]}"},
		{"GET", "/v1/customers/me/favorite-stores", ""},
		{"GET", "/v1/customers/me/favorite-stores/store-a", ""},
		{"PUT", "/v1/customers/me/favorite-stores/store-a", "{\"favorite\":false}"},
		{"GET", "/v1/addresses", ""},
		{"GET", "/v1/addresses/" + address, ""},
		{"PUT", "/v1/addresses/" + address, "{\"cityId\":\"sanaa\",\"label\":\"home\",\"details\":\"address\",\"latitude\":15.3,\"longitude\":44.2,\"expectedVersion\":0}"},
	} {
		t.Run(route.method+" "+route.path, func(t *testing.T) {
			req := httptest.NewRequest(route.method, route.path, strings.NewReader(route.body))
			if route.body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != 401 || w.Header().Get("WWW-Authenticate") != "Bearer realm=\"dsh\"" ||
				w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Content-Type-Options") != "nosniff" ||
				w.Header().Get("Content-Type") != "application/json" ||
				w.Body.String() != "{\"error\":\"UNAUTHORIZED_OR_OWNER_UNAVAILABLE\"}\n" {
				t.Fatalf("private denial=%d %v %s", w.Code, w.Header(), w.Body)
			}
		})
	}
	w := httptest.NewRecorder()
	jsonwire.WriteJSON(w, http.StatusOK, make(chan int), jsonwire.PlainErrorResponse)
	if w.Code != 503 || w.Body.String() != "{\"error\":\"OWNER_UNAVAILABLE\"}\n" ||
		w.Header().Get("WWW-Authenticate") != "" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("encoding failure=%d %v %s", w.Code, w.Header(), w.Body)
	}
}

func TestCustomerResponsePreservesWireSemantics(t *testing.T) {
	for _, tc := range []struct {
		status int
		code   string
	}{
		{400, "INVALID_REQUEST"},
		{401, "UNAUTHORIZED"},
		{403, "UNAUTHORIZED_OR_OWNER_UNAVAILABLE"},
		{403, "UNAUTHORIZED"},
		{404, "ADDRESS_NOT_FOUND"},
		{404, "CITY_UNAVAILABLE"},
		{404, "STORE_OR_OFFER_NOT_AVAILABLE"},
		{404, "STORE_UNAVAILABLE"},
		{409, "CART_VERSION_OR_OPERATION_CONFLICT"},
		{409, "ADDRESS_VERSION_CONFLICT"},
		{503, "OWNER_UNAVAILABLE"},
		{503, "OPERATION_RESULT_UNKNOWN"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			w := httptest.NewRecorder()
			jsonwire.WriteJSON(w, tc.status, map[string]string{"error": tc.code}, jsonwire.PlainErrorResponse)
			challenge := ""
			if tc.status == 401 {
				challenge = "Bearer realm=\"dsh\""
			}
			if w.Code != tc.status || w.Body.String() != "{\"error\":\""+tc.code+"\"}\n" ||
				w.Header().Get("WWW-Authenticate") != challenge ||
				w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("response=%d %v %s", w.Code, w.Header(), w.Body)
			}
		})
	}
	w := httptest.NewRecorder()
	jsonwire.WriteJSON(w, http.StatusOK, Snapshot{ActorID: "customer-a", StoreID: "store-a", Lines: []Line{}}, jsonwire.PlainErrorResponse)
	if w.Code != 200 || w.Body.String() != "{\"actorId\":\"customer-a\",\"storeId\":\"store-a\",\"version\":0,\"lines\":[]}\n" ||
		w.Header().Get("WWW-Authenticate") != "" || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("success=%d %v %s", w.Code, w.Header(), w.Body)
	}
}

func TestCustomerReadRepresentationAdmission(t *testing.T) {
	handler, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, "dsh_test_commands", commandAdmissionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/v1/carts", "/v1/carts/store-a", "/v1/carts/store-a/merchandise-estimate?expectedVersion=0", "/v1/carts/store-a/serviceability?addressId=" + commandAdmissionAddressID, "/v1/customers/me/favorite-stores", "/v1/customers/me/favorite-stores/store-a", "/v1/addresses", "/v1/addresses/" + commandAdmissionAddressID} {
		t.Run(path, func(t *testing.T) {
			for _, tc := range []struct {
				name  string
				alter func(*http.Request)
				want  int
			}{
				{"valid", func(*http.Request) {}, 401},
				{"media", func(r *http.Request) { r.Header.Set("Content-Type", "application/json") }, 400},
				{"encoding", func(r *http.Request) { r.Header.Set("Content-Encoding", "gzip") }, 400},
				{"trailer declaration", func(r *http.Request) { r.Header.Set("Trailer", "X-Extra") }, 400},
				{"trailer", func(r *http.Request) { r.Trailer = http.Header{"X-Extra": []string{"value"}} }, 400},
				{"undeclared content", func(r *http.Request) { r.Body = io.NopCloser(strings.NewReader("x")); r.ContentLength = 0 }, 400},
				{"fragment", func(r *http.Request) { r.URL.Fragment = "extra" }, 400},
			} {
				t.Run(tc.name, func(t *testing.T) {
					req := httptest.NewRequest("GET", path, nil)
					tc.alter(req)
					w := httptest.NewRecorder()
					handler.ServeHTTP(w, req)
					if w.Code != tc.want {
						t.Fatalf("got %d want %d", w.Code, tc.want)
					}
				})
			}
		})
	}
}

func TestCustomerCartOwnerSchemaDomain(t *testing.T) {
	for _, size := range []int{1, 50, 51, 54, 55} {
		schema := "dsh_test_" + strings.Repeat("a", size)
		handler, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, schema, commandAdmissionIdentity{})
		want := size <= 54
		if (err == nil && handler != nil) != want {
			t.Errorf("schema length %d: admitted=%v want=%v", len(schema), err == nil, want)
		}
	}
	for _, schema := range []string{"dsh", "public", "dsh_test_", "identity_test_dev", "dsh_test_a.b", "dsh_test_ع", "dsh_test_A", "dsh_test_a\x00"} {
		if handler, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, schema, commandAdmissionIdentity{}); err == nil || handler != nil {
			t.Errorf("invalid isolated schema admitted: %q", schema)
		}
	}
}

func TestCustomerCommandFullWireDomains(t *testing.T) {
	handler, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, "dsh_test_commands", commandAdmissionIdentity{})
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	for i := range 20 {
		lines = append(lines, fmt.Sprintf(`{"offerId":"%s%02d","quantity":2147483647}`, strings.Repeat(`\u0061`, 62), i))
	}
	cart := `{"operationId":"` + strings.Repeat(`\u0061`, 128) + `","expectedVersion":9007199254740990,"lines":[` + strings.Join(lines, ",") + `]}`
	checkout := `{"expectedCartVersion":1,"salesChannel":"DIRECT","recipientPurpose":"OTHER","fulfillmentMode":"PARTNER_CAPTAIN","addressId":"addr-00000000000000000000000000000001","expectedAddressVersion":2,"recipientName":"` + strings.Repeat(`\ud83d\ude00`, 100) + `","recipientPhone":"+967700000001","deliveryInstructions":"` + strings.Repeat(`\ud83d\ude00`, 300) + `"}`
	for _, route := range []struct {
		name, method, path, body string
		oldLimit, limit          int
	}{
		{"cart", "PUT", "/v1/carts/store-a", cart, 8192, 16384},
		{"checkout", "POST", "/v1/carts/store-a/checkout-review", checkout, 4096, 8192},
	} {
		t.Run(route.name, func(t *testing.T) {
			if len(route.body) <= route.oldLimit || len(route.body) > route.limit {
				t.Fatalf("invalid test size: %d", len(route.body))
			}
			for _, tc := range []struct {
				name, body string
				want       int
			}{
				{"full", route.body, 401},
				{"exact ceiling", route.body + strings.Repeat(" ", route.limit-len(route.body)), 401},
				{"over ceiling", route.body + strings.Repeat(" ", route.limit-len(route.body)+1), 400},
			} {
				t.Run(tc.name, func(t *testing.T) {
					req := httptest.NewRequest(route.method, route.path, strings.NewReader(tc.body))
					req.Header.Set("Content-Type", "application/json")
					w := httptest.NewRecorder()
					handler.ServeHTTP(w, req)
					// Valid representation must proceed to authentication, without
					// touching an owner or admitting any unauthorized effect.
					if w.Code != tc.want {
						t.Fatalf("status=%d want=%d bytes=%d", w.Code, tc.want, len(tc.body))
					}
				})
			}
		})
	}
}

// Count both authority paths: a rejection is not proven merely by a 400
// if the request has already consulted Identity or attempted owner work.
type targetAdmissionIdentity struct {
	nativeCalls, grantCalls int
	operation               string
}

func (owner *targetAdmissionIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	owner.nativeCalls++
	return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
}
func (owner *targetAdmissionIdentity) ResolveBrowserOwnerGrant(_ context.Context, _, operation string) (identityaccess.VerifiedActor, error) {
	owner.grantCalls++
	owner.operation = operation
	return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
}

func TestCustomerRoutesRejectNoncanonicalTargetsBeforeIdentity(t *testing.T) {
	const address = "/v1/addresses/addr-00000000000000000000000000000001"
	const cart = "/v1/carts/store-a"
	const favorite = "/v1/customers/me/favorite-stores/store-a"
	const intent = cart + "/checkout-intents/intent-test-01"
	const composition = "/v1/customers/me/multi-store-checkouts/compose-op-0001"
	routes := []struct{ method, target, body, operation string }{
		{"GET", "/v1/carts", "", "listCurrentCustomerCarts"},
		{"GET", cart, "", "getCurrentCustomerCart"},
		{"PUT", cart, `{"operationId":"cart-op-0001","expectedVersion":0,"lines":[]}`, "replaceCurrentCustomerCart"},
		{"GET", cart + "/merchandise-estimate?expectedVersion=1", "", "estimateCurrentCustomerCartMerchandise"},
		{"GET", cart + "/serviceability?addressId=addr-00000000000000000000000000000001", "", "evaluateCurrentCustomerDeliveryAddress"},
		{"POST", cart + "/checkout-review", intentSelection, "reviewCurrentCustomerCheckout"},
		{"GET", cart + "/checkout-intents", "", "listCurrentCustomerCheckoutIntents"},
		{"GET", intent, "", "readCurrentCustomerCheckoutIntent"},
		{"POST", intent, intentSelection, "recordCurrentCustomerCheckoutIntent"},
		{"GET", composition, "", "readCurrentCustomerCheckoutComposition"},
		{"POST", composition, `{"children":[{"storeId":"store-a","operationId":"checkout-op-0001"},{"storeId":"store-b","operationId":"checkout-op-0002"}]}`, "recordCurrentCustomerCheckoutComposition"},
		{"GET", "/v1/customers/me/favorite-stores", "", "listCurrentCustomerFavoriteStores"},
		{"GET", favorite, "", "getCurrentCustomerFavoriteStore"},
		{"PUT", favorite, `{"favorite":false}`, "setCurrentCustomerFavoriteStore"},
		{"GET", "/v1/addresses", "", "listCurrentCustomerAddresses"},
		{"GET", address, "", "getCurrentCustomerAddress"},
		{"PUT", address, `{"cityId":"sanaa","label":"Home","details":"Street","latitude":15.3,"longitude":44.2,"expectedVersion":0}`, "saveCurrentCustomerAddress"},
	}

	for _, route := range routes {
		t.Run(route.method+" "+route.target, func(t *testing.T) {
			targetPath := strings.SplitN(route.target, "?", 2)[0]
			aliases := []string{strings.Replace(route.target, "/v1/", "/%761/", 1), targetPath + "?", targetPath + "?actorId=foreign"}
			for _, credential := range []struct {
				name, token   string
				native, grant int
			}{
				{"native", strings.Repeat("A", 43), 1, 0},
				{"grant", strings.Repeat("A", 91), 0, 1},
			} {
				t.Run(credential.name, func(t *testing.T) {
					owner := &targetAdmissionIdentity{}
					h, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, "dsh_test_commands", owner)
					if err != nil {
						t.Fatal(err)
					}
					run := func(target string) *httptest.ResponseRecorder {
						r := httptest.NewRequest(route.method, target, strings.NewReader(route.body))
						r.Header.Set("Authorization", "Bearer "+credential.token)
						if route.body != "" {
							r.Header.Set("Content-Type", "application/json")
						}
						w := httptest.NewRecorder()
						h.ServeHTTP(w, r)
						return w
					}
					for _, alias := range aliases {
						w := run(alias)
						if w.Code != http.StatusBadRequest || owner.nativeCalls != 0 || owner.grantCalls != 0 || w.Body.String() != "{\"error\":\"INVALID_REQUEST\"}\n" {
							t.Errorf("noncanonical target %s: status=%d native=%d grant=%d body=%s", alias, w.Code, owner.nativeCalls, owner.grantCalls, w.Body.String())
						}
					}
					// Positive control: a canonical request reaches exactly the
					// appropriate authority, without contacting a real database.
					w := run(route.target)
					wantOperation := ""
					if credential.grant == 1 {
						wantOperation = route.operation
					}
					if w.Code != http.StatusServiceUnavailable || owner.nativeCalls != credential.native || owner.grantCalls != credential.grant || owner.operation != wantOperation {
						t.Errorf("canonical route: status=%d native=%d grant=%d operation=%q want=%q", w.Code, owner.nativeCalls, owner.grantCalls, owner.operation, wantOperation)
					}
				})
			}
			if route.method == http.MethodGet {
				allowed := "GET"
				for _, other := range routes {
					if strings.SplitN(other.target, "?", 2)[0] == targetPath && other.method != "GET" {
						allowed += ", " + other.method
					}
				}
				owner := &targetAdmissionIdentity{}
				h, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, "dsh_test_commands", owner)
				if err != nil {
					t.Fatal(err)
				}
				r := httptest.NewRequest(http.MethodHead, route.target, nil)
				r.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 91))
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != allowed || owner.nativeCalls != 0 || owner.grantCalls != 0 {
					t.Errorf("implicit HEAD: status=%d Allow=%q native=%d grant=%d", w.Code, w.Header().Get("Allow"), owner.nativeCalls, owner.grantCalls)
				}
			}
		})
	}
}

// Exercise every single-selector Customer operation through the real router.
// Positive cases reach exactly their own Identity operation; malformed
// selectors cannot reach either Identity path or the database.
func TestCustomerSingleSelectorsBeforeIdentity(t *testing.T) {
	for _, route := range []struct {
		path, key, value, invalid, operation string
		optional                             bool
	}{
		{"/v1/carts", "after", "store-a", "BAD", "listCurrentCustomerCarts", true},
		{"/v1/addresses", "after", "addr-00000000000000000000000000000001", "store-a", "listCurrentCustomerAddresses", true},
		{"/v1/customers/me/favorite-stores", "after", "store-a", "BAD", "listCurrentCustomerFavoriteStores", true},
		{"/v1/carts/store-a/checkout-intents", "after", "intent-test-01", "bad", "listCurrentCustomerCheckoutIntents", true},
		{"/v1/carts/store-a/merchandise-estimate", "expectedVersion", "0", "01", "estimateCurrentCustomerCartMerchandise", false},
		{"/v1/carts/store-a/serviceability", "addressId", "addr-00000000000000000000000000000001", "store-a", "evaluateCurrentCustomerDeliveryAddress", false},
	} {
		t.Run(route.path, func(t *testing.T) {
			for _, grant := range []bool{false, true} {
				owner := &targetAdmissionIdentity{}
				h, err := mountCustomerRoutes(http.NewServeMux(), &sql.DB{}, "dsh_test_commands", owner)
				if err != nil {
					t.Fatal(err)
				}
				run := func(suffix string) int {
					r := httptest.NewRequest(http.MethodGet, route.path+suffix, nil)
					length := 43
					if grant {
						length = 91
					}
					r.Header.Set("Authorization", "Bearer "+strings.Repeat("A", length))
					w := httptest.NewRecorder()
					h.ServeHTTP(w, r)
					return w.Code
				}
				pair := route.key + "=" + route.value
				invalid := []string{"?", "?" + route.key, "?" + route.key + "=", "?" + route.key + "=%ZZ", "?" + route.key + "=" + route.invalid, "?" + pair + "&", "?&" + pair, "?" + pair + "&" + pair, "?" + pair + "&actorId=foreign", "?actorId=foreign"}
				if !route.optional {
					invalid = append(invalid, "")
				}
				for _, suffix := range invalid {
					if got := run(suffix); got != 400 || owner.nativeCalls != 0 || owner.grantCalls != 0 {
						t.Errorf("%s: status=%d native=%d grant=%d", suffix, got, owner.nativeCalls, owner.grantCalls)
					}
				}
				valid := []string{"?" + pair}
				if route.optional {
					valid = append(valid, "")
				}
				for _, suffix := range valid {
					owner.nativeCalls, owner.grantCalls, owner.operation = 0, 0, ""
					got := run(suffix)
					if got != 503 || (!grant && (owner.nativeCalls != 1 || owner.grantCalls != 0)) || (grant && (owner.nativeCalls != 0 || owner.grantCalls != 1 || owner.operation != route.operation)) {
						t.Errorf("valid %q: status=%d native=%d grant=%d operation=%q", suffix, got, owner.nativeCalls, owner.grantCalls, owner.operation)
					}
				}
			}
		})
	}
}
