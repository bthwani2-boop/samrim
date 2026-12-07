package employees

import (
	"context"
	"errors"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type employeeRecheckIdentity struct {
	actor    identityaccess.VerifiedActor
	readErr  error
	grantErr error
}

func (fake employeeRecheckIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	return fake.actor, fake.readErr
}
func (fake employeeRecheckIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	return fake.grantErr
}

func TestEmployeeReadRequiresCurrentSameActorAndHRGrant(t *testing.T) {
	operator := identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}
	for _, tc := range []struct {
		name, actor string
		state       employeeRecheckIdentity
		want        int
	}{
		{"current authorized operator", operator.Subject, employeeRecheckIdentity{actor: operator}, 200},
		{"session revoked while reading", operator.Subject, employeeRecheckIdentity{readErr: identityaccess.ErrUnauthorized}, 401},
		{"identity owner unavailable", operator.Subject, employeeRecheckIdentity{readErr: identityaccess.ErrIdentityUnavailable}, 503},
		{"token changed actor", operator.Subject, employeeRecheckIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-b", Role: identityaccess.OperatorRole}}, 401},
		{"operator role revoked", operator.Subject, employeeRecheckIdentity{actor: identityaccess.VerifiedActor{Subject: operator.Subject, Role: identityaccess.MerchantRole}}, 403},
		{"HR grant revoked", operator.Subject, employeeRecheckIdentity{actor: operator, grantErr: identityaccess.ErrForbidden}, 403},
		{"missing initial Identity actor fails closed", "", employeeRecheckIdentity{actor: operator}, 503},
		{"unexpected Identity failure does not disclose records", operator.Subject, employeeRecheckIdentity{readErr: errors.New("internal failure")}, 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := employeeAccess{identity: tc.state, actor: tc.actor, token: employeeTestBearer("source-token")}
			r := httptest.NewRequest(http.MethodGet, "/v1/operators/employees", nil)
			w := httptest.NewRecorder()
			got := a.confirmHTTP(w, r)
			if got != (tc.want == 200) || w.Code != tc.want || strings.Contains(w.Body.String(), operator.Subject) {
				t.Fatalf("authorized=%t status=%d want=%d body=%s", got, w.Code, tc.want, w.Body)
			}
		})
	}
}

func TestMerchantEmployeeReadAuthorization(t *testing.T) {
	for _, tc := range []struct {
		name  string
		actor identityaccess.VerifiedActor
		err   error
		want  int
	}{
		{"same merchant", identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, nil, 200},
		{"other actor", identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}, nil, 401},
		{"operator cannot use merchant route", identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.OperatorRole}, nil, 403},
		{"revoked", identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := employeeAccess{identity: employeeRecheckIdentity{actor: tc.actor, readErr: tc.err}, actor: "merchant-a", merchant: true, token: employeeTestBearer("source-token")}
			r := httptest.NewRequest(http.MethodGet, "/v1/stores/store-a/employees", nil)
			w := httptest.NewRecorder()
			got := a.confirmHTTP(w, r)
			if w.Code != tc.want || got != (tc.want == 200) {
				t.Fatalf("merchant authorization permitted=%t status=%d want=%d", got, w.Code, tc.want)
			}
		})
	}
}

func TestEmployeeActorRepresentation(t *testing.T) {
	for _, value := range []string{"", " trailing", "trailing ", "x\x00y", strings.Repeat("\u0639", 65), string([]byte{0xff})} {
		for _, merchant := range []bool{false, true} {
			a := employeeAccess{identity: employeeRecheckIdentity{}, actor: value, merchant: merchant}
			role := identityaccess.OperatorRole
			if merchant {
				role = identityaccess.MerchantRole
			}
			if err := a.verifyActor(t.Context(), identityaccess.VerifiedActor{Subject: value, Role: role}); !errors.Is(err, identityaccess.ErrUnauthorized) {
				t.Fatalf("noncanonical actor admitted: %q: %v", value, err)
			}
		}
	}
}

func TestEmployeeRegistrationWireAdmission(t *testing.T) {
	const valid = `{"operationId":"00000000-0000-0000-0000-000000000001","displayName":"Employee","department":"Operations","jobTitle":"Coordinator","startDate":"2026-11-22"}`
	for _, tc := range []struct {
		name, body, suffix string
		contentTypes       []string
		encoding           string
		want               int
	}{
		{"valid reaches authorization", valid, "", []string{"application/json"}, "", 401},
		{"UTF8 charset reaches authorization", valid, "", []string{"application/json; charset=UTF-8"}, "", 401},
		{"duplicate", strings.Replace(valid, "{", `{"displayName":"Other",`, 1), "", []string{"application/json"}, "", 400},
		{"escaped duplicate", strings.Replace(valid, "{", `{"display\u004eame":"Other",`, 1), "", []string{"application/json"}, "", 400},
		{"case variant", strings.Replace(valid, "displayName", "DisplayName", 1), "", []string{"application/json"}, "", 400},
		{"unknown", strings.Replace(valid, "{", `{"extra":true,`, 1), "", []string{"application/json"}, "", 400},
		{"malformed Unicode", strings.Replace(valid, "Employee", `\ud800`, 1), "", []string{"application/json"}, "", 400},
		{"invalid UTF8", strings.Replace(valid, "Employee", string([]byte{0xff}), 1), "", []string{"application/json"}, "", 400},
		{"trailing JSON", valid + " {}", "", []string{"application/json"}, "", 400},
		{"null required", strings.Replace(valid, `"Employee"`, "null", 1), "", []string{"application/json"}, "", 400},
		{"duplicate media", valid, "", []string{"application/json", "application/json"}, "", 400},
		{"unsupported charset", valid, "", []string{"application/json; charset=iso-8859-1"}, "", 400},
		{"duplicate charset", valid, "", []string{"application/json; charset=utf-8; charset=utf-8"}, "", 400},
		{"extended charset", valid, "", []string{"application/json; charset*=utf-8''utf-8"}, "", 400},
		{"trailing separator", valid, "", []string{"application/json;"}, "", 400},
		{"unknown media parameter", valid, "", []string{"application/json; custom=x"}, "", 400},
		{"content encoding", valid, "", []string{"application/json"}, "gzip", 400},
		{"empty query marker", valid, "?", []string{"application/json"}, "", 400},
		{"nonempty query", valid, "?cursor=x", []string{"application/json"}, "", 400},
		{"missing media", valid, "", nil, "", 400},
		{"wrong media", valid, "", []string{"text/plain"}, "", 400},
		{"oversized", valid + strings.Repeat(" ", 4096), "", []string{"application/json"}, "", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/v1/operators/employees"+tc.suffix, strings.NewReader(tc.body))
			r.Header["Content-Type"] = tc.contentTypes
			if tc.encoding != "" {
				r.Header.Set("Content-Encoding", tc.encoding)
			}
			w := httptest.NewRecorder()
			a := employeeAccess{identity: employeeRecheckIdentity{readErr: identityaccess.ErrUnauthorized}, actor: "operator-a", token: employeeTestBearer("source-token")}
			a.register(w, r)
			if w.Code != tc.want {
				t.Fatalf("status=%d want=%d body=%s", w.Code, tc.want, w.Body)
			}
		})
	}
}

func TestEmployeeReadWireAdmission(t *testing.T) {
	const id = "00000000-0000-0000-0000-000000000001"
	for _, tc := range []struct {
		name, query, body, encoding string
		chunked                     bool
	}{
		{"content", "", "x", "", false},
		{"chunked", "", "", "", true},
		{"content encoding", "", "", "gzip", false},
		{"bare query", "?", "", "", false},
		{"unknown query", "?employerId=other", "", "", false},
		{"duplicate cursor", "?cursor=" + id + "&cursor=" + id, "", "", false},
		{"empty cursor", "?cursor=", "", "", false},
		{"invalid endState", "?endState=ACTIVE", "", "", false},
		{"malformed percent", "?cursor=%ZZ", "", "", false},
		{"empty query segment", "?cursor=" + id + "&", "", "", false},
	} {
		for _, op := range []struct {
			name   string
			handle func(employeeAccess, http.ResponseWriter, *http.Request)
		}{
			{"list", employeeAccess.list}, {"detail", employeeAccess.detail}, {"audit", employeeAccess.audit},
		} {
			t.Run(tc.name+"/"+op.name, func(t *testing.T) {
				r := httptest.NewRequest(http.MethodGet, "/v1/operators/employees"+tc.query, strings.NewReader(tc.body))
				r.SetPathValue("id", id)
				if tc.encoding != "" {
					r.Header.Set("Content-Encoding", tc.encoding)
				}
				if tc.chunked {
					r.TransferEncoding = []string{"chunked"}
					r.ContentLength = -1
				}
				w := httptest.NewRecorder()
				op.handle(employeeAccess{}, w, r)
				if w.Code != 400 {
					t.Fatalf("status=%d body=%s", w.Code, w.Body)
				}
			})
		}
	}
	for _, query := range []string{"", "?cursor=" + id, "?endState=NO_END_DATE", "?cursor=" + id + "&endState=HAS_END_DATE"} {
		r := httptest.NewRequest(http.MethodGet, "/v1/operators/employees"+query, nil)
		if _, _, ok := listSelectors(r); !ok {
			t.Fatalf("valid selector rejected: %s", query)
		}
	}
	r := httptest.NewRequest(http.MethodGet, "/v1/operators/employees/"+id, nil)
	r.SetPathValue("id", id)
	if got, ok := recordSelector(r); !ok || got != id {
		t.Fatal("valid detail rejected")
	}
	r.SetPathValue("id", "invalid")
	if _, ok := recordSelector(r); ok {
		t.Fatal("invalid record ID admitted")
	}
}

func TestEmployeeFailureResponseContract(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want int
		body string
	}{
		{"unauthorized", identityaccess.ErrUnauthorized, 401, "{\"code\":\"UNAUTHENTICATED\"}"},
		{"forbidden", identityaccess.ErrForbidden, 403, "{\"code\":\"EMPLOYEE_SCOPE_FORBIDDEN\"}"},
		{"identity unavailable", identityaccess.ErrIdentityUnavailable, 503, "{\"code\":\"IDENTITY_OWNER_UNAVAILABLE\"}"},
		{"unknown", errors.New("private internal detail"), 503, "{\"code\":\"IDENTITY_OWNER_UNAVAILABLE\"}"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			identityFailure(w, tc.err)
			wantChallenge := ""
			if tc.want == 401 {
				wantChallenge = "Bearer realm=\"dsh\""
			}
			if w.Code != tc.want || w.Body.String() != tc.body || w.Header().Get("WWW-Authenticate") != wantChallenge ||
				w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Content-Type-Options") != "nosniff" ||
				w.Header().Get("Content-Type") != "application/json" {
				t.Fatalf("response=%d %v %s", w.Code, w.Header(), w.Body)
			}
		})
	}
	w := httptest.NewRecorder()
	jsonwire.WriteJSON(w, http.StatusOK, make(chan int), jsonwire.EmployeeResponse)
	if w.Code != 503 || w.Body.String() != "{\"code\":\"EMPLOYEE_OWNER_UNAVAILABLE\"}" ||
		w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("WWW-Authenticate") != "" {
		t.Fatalf("failed serialization=%d %v %s", w.Code, w.Header(), w.Body)
	}
}

func TestEmployeeAllFailureCodes(t *testing.T) {
	for _, tc := range []struct {
		code     failureCode
		status   int
		wantCode string
	}{
		{unauthenticated, 401, "UNAUTHENTICATED"},
		{scopeForbidden, 403, "EMPLOYEE_SCOPE_FORBIDDEN"},
		{queryInvalid, 400, "EMPLOYEE_QUERY_INVALID"},
		{registrationInvalid, 400, "EMPLOYEE_REGISTRATION_INVALID"},
		{employeeNotFound, 404, "EMPLOYEE_NOT_FOUND"},
		{operationReused, 409, "EMPLOYEE_OPERATION_REUSED"},
		{registrationUnconfirmed, 503, "EMPLOYEE_REGISTRATION_UNCONFIRMED"},
		{ownerUnavailable, 503, "EMPLOYEE_OWNER_UNAVAILABLE"},
		{identityUnavailable, 503, "IDENTITY_OWNER_UNAVAILABLE"},
		{"private unrecognized detail", 503, "EMPLOYEE_OWNER_UNAVAILABLE"},
	} {
		t.Run(string(tc.code), func(t *testing.T) {
			w := httptest.NewRecorder()
			failure(w, tc.code)
			wantChallenge := ""
			if tc.status == 401 {
				wantChallenge = "Bearer realm=\"dsh\""
			}
			if w.Code != tc.status || w.Body.String() != "{\"code\":\""+tc.wantCode+"\"}" ||
				w.Header().Get("WWW-Authenticate") != wantChallenge ||
				w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("X-Content-Type-Options") != "nosniff" {
				t.Fatalf("response=%d %v %s", w.Code, w.Header(), w.Body)
			}
		})
	}
}

func TestEmployeeRegistrationUnicodeOwnerDomain(t *testing.T) {
	const prefix = `{"operationId":"00000000-0000-4000-8000-000000000001","displayName":"`
	const suffix = `","department":"Ops","jobTitle":"Role","startDate":"2026-11-20"}`
	for _, tc := range []struct {
		name, value, want string
		valid             bool
	}{
		{"NEL edges", "\u0085Name\u0085", "Name", true},
		{"NBSP edges", "\u00a0Name\u202f", "Name", true},
		{"BOM is not whitespace", "\ufeff", "\ufeff", true},
		{"BOM edges preserved", "\ufeffName\ufeff", "\ufeffName\ufeff", true},
		{"scalar boundary", strings.Repeat("\U0001F600", 120), strings.Repeat("\U0001F600", 120), true},
		{"scalar overflow", strings.Repeat("\U0001F600", 121), "", false},
		{"space only", "\u0085", "", false},
		{"control inside", "Name\u0085X", "", false},
		{"replacement", "\ufffd", "", false},
		{"post trim limit", " " + strings.Repeat("a", 120) + " ", strings.Repeat("a", 120), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/v1/operators/employees", strings.NewReader(prefix+tc.value+suffix))
			r.Header.Set("Content-Type", "application/json")
			got, ok := registrationInput(httptest.NewRecorder(), r)
			if ok != tc.valid || (ok && got.DisplayName != tc.want) {
				t.Fatalf("admission=%t name=%q want=%t %q", ok, got.DisplayName, tc.valid, tc.want)
			}
		})
	}
}

func TestEmployeeProfileCorrectionWire(t *testing.T) {
	const id = "00000000-0000-4000-8000-000000000001"
	const valid = `{"expectedVersion":1,"profile":{"displayName":" Employee ","department":"Operations","jobTitle":"Coordinator"},"reason":"Correct assignment"}`
	for _, tc := range []struct {
		name, body, query string
		want              int
	}{
		{"valid requires authorization", valid, "", 401},
		{"zero version", strings.Replace(valid, "\"expectedVersion\":1", "\"expectedVersion\":0", 1), "", 400},
		{"overflow", strings.Replace(valid, "\"expectedVersion\":1", "\"expectedVersion\":9007199254740991", 1), "", 400},
		{"null version", strings.Replace(valid, "\"expectedVersion\":1", "\"expectedVersion\":null", 1), "", 400},
		{"unknown identity grant", strings.Replace(valid, "{", "{\"role\":\"operator\",", 1), "", 400},
		{"unknown lifecycle field", strings.Replace(valid, "{", "{\"endDate\":null,", 1), "", 400},
		{"duplicate profile", strings.Replace(valid, "\"displayName\":", "\"displayName\":\"Other\",\"displayName\":", 1), "", 400},
		{"case variant", strings.Replace(valid, "department", "Department", 1), "", 400},
		{"blank reason", strings.Replace(valid, "Correct assignment", "  ", 1), "", 400},
		{"bad query", valid, "?employerId=other", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPatch, "/v1/operators/employees/"+id+tc.query, strings.NewReader(tc.body))
			r.SetPathValue("id", id)
			r.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			a := employeeAccess{identity: employeeRecheckIdentity{readErr: identityaccess.ErrUnauthorized}, actor: "operator-a"}
			a.changeProfile(w, r)
			if w.Code != tc.want {
				t.Fatalf("status=%d want=%d: %s", w.Code, tc.want, w.Body)
			}
		})
	}
}

func TestEmployeeProfileHistorySelector(t *testing.T) {
	const id = "00000000-0000-4000-8000-000000000001"
	for _, tc := range []struct {
		query  string
		before int64
		ok     bool
	}{
		{"", 0, true}, {"?beforeVersion=2", 2, true}, {"?beforeVersion=9007199254740991", 9007199254740991, true},
		{"?", 0, false}, {"?beforeVersion=1", 0, false}, {"?beforeVersion=02", 0, false}, {"?beforeVersion=+2", 0, false},
		{"?beforeVersion=9007199254740992", 0, false}, {"?beforeVersion=2&beforeVersion=3", 0, false},
		{"?beforeVersion=2&", 0, false}, {"?employerId=other", 0, false},
	} {
		r := httptest.NewRequest(http.MethodGet, "/v1/operators/employees/"+id+"/profile-changes"+tc.query, nil)
		r.SetPathValue("id", id)
		got, before, ok := profileHistorySelectors(r)
		if ok != tc.ok || (ok && (got != id || before != tc.before)) {
			t.Fatalf("%s: %s %d %t", tc.query, got, before, ok)
		}
	}
}

type employeeBrowserRecheck struct {
	employeeRecheckIdentity
	operation string
	calls     int
}

func (i *employeeBrowserRecheck) ResolveBrowserOwnerGrant(_ context.Context, _, operation string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if operation != i.operation {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	if i.grantErr != nil {
		return identityaccess.VerifiedActor{}, i.grantErr
	}
	return i.actor, i.readErr
}
func (i *employeeBrowserRecheck) RequireOperatorPermission(context.Context, string, string, string) error {
	// Browser credentials must never be forwarded to the native permission endpoint.
	return errors.New("unexpected native permission request")
}
func TestCompanyBrowserEmployeeAuthorityRechecked(t *testing.T) {
	i := &employeeBrowserRecheck{employeeRecheckIdentity: employeeRecheckIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}, operation: "listCompanyEmployees"}
	access := employeeAccess{identity: i, actor: "operator-a", operation: i.operation, token: "synthetic"}
	if err := access.confirm(t.Context()); err != nil {
		t.Fatal(err)
	}
	i.grantErr = identityaccess.ErrForbidden
	if err := access.confirm(t.Context()); !errors.Is(err, identityaccess.ErrForbidden) {
		t.Fatal("withdrawn HR authority survived", err)
	}
	i.grantErr = nil
	access.operation = "getCompanyEmployee"
	if err := access.confirm(t.Context()); !errors.Is(err, identityaccess.ErrUnauthorized) {
		t.Fatal("foreign operation survived", err)
	}
	access.operation = i.operation
	i.actor.Role = identityaccess.MerchantRole
	if err := access.confirm(t.Context()); !errors.Is(err, identityaccess.ErrForbidden) {
		t.Fatal("foreign role survived", err)
	}
	if i.calls != 4 {
		t.Fatal("authority was not checked every time", i.calls)
	}
}

func TestEmployeeEmptyRequestRepresentationAcrossReads(t *testing.T) {
	for _, op := range []struct {
		name   string
		handle func(employeeAccess, http.ResponseWriter, *http.Request)
	}{
		{"list", employeeAccess.list}, {"detail", employeeAccess.detail}, {"audit", employeeAccess.audit}, {"history", employeeAccess.history},
	} {
		for name, alter := range testfixture.InvalidEmptyRepresentations() {
			t.Run(op.name+"/"+name, func(t *testing.T) {
				r := httptest.NewRequest("GET", "/v1/operators/employees", nil)
				r.SetPathValue("id", "00000000-0000-0000-0000-000000000001")
				alter(r)
				w := httptest.NewRecorder()
				op.handle(employeeAccess{}, w, r)
				if w.Code != 400 {
					t.Fatalf("representation admitted: %d %s", w.Code, w.Body)
				}
			})
		}
	}
}

type employeeCancelledObservation struct {
	actor                         identityaccess.VerifiedActor
	cancel                        context.CancelFunc
	at                            string
	sessions, grants, permissions int
}

func (i *employeeCancelledObservation) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.sessions++
	if i.at == "session" {
		i.cancel()
	}
	return i.actor, nil
}
func (i *employeeCancelledObservation) ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error) {
	i.grants++
	if i.at == "grant" {
		i.cancel()
	}
	return i.actor, nil
}
func (i *employeeCancelledObservation) RequireOperatorPermission(context.Context, string, string, string) error {
	i.permissions++
	if i.at == "permission" {
		i.cancel()
	}
	return nil
}

func TestEmployeeAuthorityCannotOutliveRequest(t *testing.T) {
	for _, tc := range []struct {
		name, operation, at           string
		role                          identityaccess.ActorRole
		sessions, grants, permissions int
	}{
		{"before-native", "", "before", identityaccess.OperatorRole, 0, 0, 0},
		{"native-company", "", "session", identityaccess.OperatorRole, 1, 0, 0},
		{"native-merchant", "", "session", identityaccess.MerchantRole, 1, 0, 0},
		{"native-HR", "", "permission", identityaccess.OperatorRole, 1, 0, 1},
		{"before-browser", "listCompanyEmployees", "before", identityaccess.OperatorRole, 0, 0, 0},
		{"browser-company", "listCompanyEmployees", "grant", identityaccess.OperatorRole, 0, 1, 0},
		{"browser-merchant", "listMerchantEmployees", "grant", identityaccess.MerchantRole, 0, 1, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			i := &employeeCancelledObservation{actor: identityaccess.VerifiedActor{Subject: "employee-actor", Role: tc.role}, cancel: cancel, at: tc.at}
			a := employeeAccess{identity: i, actor: i.actor.Subject, merchant: tc.role == identityaccess.MerchantRole, operation: tc.operation}
			if tc.at == "before" {
				cancel()
			}
			if err := a.confirm(ctx); !errors.Is(err, identityaccess.ErrIdentityUnavailable) {
				t.Fatalf("expired authority admitted: %v", err)
			}
			if i.sessions != tc.sessions || i.grants != tc.grants || i.permissions != tc.permissions {
				t.Fatalf("unexpected observations: %d/%d/%d", i.sessions, i.grants, i.permissions)
			}
		})
	}
}
