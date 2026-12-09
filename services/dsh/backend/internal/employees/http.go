package employees

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
)

const registrationBodyLimit = 4096

// The verified actor and employer are bound to a single request, never
// supplied by its query or registration body.
type employeeAccess struct {
	identity  identityaccess.Sessions
	token     string
	operation string // exact browser grant; empty for native bearer
	actor     string
	merchant  bool
	owner     directory
}

func (a employeeAccess) verifyActor(ctx context.Context, current identityaccess.VerifiedActor) error {
	if ctx.Err() != nil {
		return identityaccess.ErrIdentityUnavailable
	}
	if !identityaccess.ValidActorID(current.Subject) || current.Subject != a.actor {
		return identityaccess.ErrUnauthorized
	}
	if a.merchant {
		if current.Role != identityaccess.MerchantRole {
			return identityaccess.ErrForbidden
		}
		return nil
	}
	if current.Role != identityaccess.OperatorRole {
		return identityaccess.ErrForbidden
	}
	// Identity rechecks the exact company operation permission on grant resolution.
	// Native sessions still require a separate current HR permission read.
	if a.operation != "" {
		return nil
	}
	err := a.identity.RequireOperatorPermission(ctx, a.token, a.actor, "hr")
	if ctx.Err() != nil {
		return identityaccess.ErrIdentityUnavailable
	}
	return err
}

func (a employeeAccess) resolve(ctx context.Context) (identityaccess.VerifiedActor, error) {
	if ctx.Err() != nil {
		return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
	}
	var current identityaccess.VerifiedActor
	var err error
	if a.operation == "" {
		current, err = a.identity.ResolveCurrentSession(ctx, a.token)
	} else {
		verifier, ok := a.identity.(interface {
			ResolveBrowserOwnerGrant(context.Context, string, string) (identityaccess.VerifiedActor, error)
		})
		if !ok {
			return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
		}
		current, err = verifier.ResolveBrowserOwnerGrant(ctx, a.token, a.operation)
	}
	if ctx.Err() != nil {
		return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
	}
	return current, err
}

// Recheck the same actor and current grant before disclosure or transaction
// completion. A completed database read is not authority.
func (a employeeAccess) confirm(ctx context.Context) error {
	if !identityaccess.ValidActorID(a.actor) {
		return identityaccess.ErrIdentityUnavailable
	}
	current, err := a.resolve(ctx)
	if err != nil {
		return err
	}
	return a.verifyActor(ctx, current)
}

func (a employeeAccess) confirmHTTP(w http.ResponseWriter, r *http.Request) bool {
	if err := a.confirm(r.Context()); err != nil {
		identityFailure(w, err)
		return false
	}
	return true
}

// A private result (including absence or conflict) is not public until the
// initiating Identity authority and the current employer scope both survive
// a fresh observation. After commit a refusal must conceal the result without
// claiming rollback. Keep both observations in this single publication path.
func (a employeeAccess) publication(ctx context.Context) (identityErr, scopeErr error) {
	if err := a.confirm(ctx); err != nil {
		return err, nil
	}
	err := a.owner.verifyScope(ctx)
	if ctx.Err() != nil {
		return identityaccess.ErrIdentityUnavailable, nil
	}
	return nil, err
}

func (a employeeAccess) admitKnownResult(w http.ResponseWriter, ctx context.Context) bool {
	identityErr, scopeErr := a.publication(ctx)
	if identityErr != nil {
		identityFailure(w, identityErr)
		return false
	}
	if scopeErr != nil {
		directoryFailure(w, scopeErr)
		return false
	}
	return true
}

func MountRoutes(mux *http.ServeMux, ctx context.Context, db *sql.DB, schema string, identity identityaccess.Sessions) (http.Handler, error) {
	if mux == nil || db == nil || !ownerschema.Isolated(schema) || identity == nil {
		return nil, errors.New("employee directory requires an isolated DSH schema and Identity")
	}
	if err := VerifyRuntime(ctx, db, schema); err != nil {
		return nil, err
	}
	mountEmployeeRoutes(mux, db, schema, identity)
	return mux, nil
}

func mountEmployeeRoutes(mux *http.ServeMux, db *sql.DB, schema string, identity identityaccess.Sessions) {
	authorize := func(method, allowed string, merchant bool, operation string, handle func(employeeAccess, http.ResponseWriter, *http.Request)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			if r.Method != method {
				w.Header().Set("Allow", allowed)
				jsonwire.WriteJSON(w, http.StatusMethodNotAllowed, map[string]string{"code": "METHOD_NOT_ALLOWED"}, jsonwire.EmployeeResponse)
				return
			}
			// Employee record IDs and Store IDs are restricted ASCII. Reject
			// encoded aliases before resolving any employee authority.
			if r.URL.RawPath != "" {
				failure(w, queryInvalid)
				return
			}
			if !browseraccess.NativeOrAdmitted(r) || len(r.Header.Values("Cookie")) != 0 {
				failure(w, scopeForbidden)
				return
			}
			access := employeeAccess{identity: identity, merchant: merchant}
			var ok bool
			if len(r.Header.Values("Origin")) != 0 {
				access.token, ok = identityaccess.BrowserOwnerGrant(r.Header)
				access.operation = operation
			} else {
				access.token, ok = identityaccess.Bearer(r.Header)
			}
			if !ok {
				failure(w, unauthenticated)
				return
			}
			actor, err := access.resolve(r.Context())
			if err != nil {
				identityFailure(w, err)
				return
			}
			access.actor = actor.Subject
			if err := access.verifyActor(r.Context(), actor); err != nil {
				identityFailure(w, err)
				return
			}
			scope := employerScope{kind: "COMPANY", id: "bthwani"}
			if merchant {
				storeID := r.PathValue("storeID")
				if !publicid.Valid(storeID) {
					failure(w, queryInvalid)
					return
				}
				scope = employerScope{kind: "MERCHANT", id: actor.Subject, storeID: storeID}
			}
			access.owner = directory{db: db, schema: schema, scope: scope}
			handle(access, w, r)
		}
	}
	// The matched route determines the exact grant purpose, never a caller selector.
	for _, route := range []struct {
		root                                            string
		merchant                                        bool
		list, detail, audit, history, correct, register string
	}{
		{"/v1/operators/employees", false, "listCompanyEmployees", "getCompanyEmployee", "getCompanyEmployeeRegistrationAudit", "listCompanyEmployeeProfileChanges", "changeCompanyEmployeeProfile", "registerCompanyEmployee"},
		{"/v1/stores/{storeID}/employees", true, "listMerchantEmployees", "getMerchantEmployee", "getMerchantEmployeeRegistrationAudit", "listMerchantEmployeeProfileChanges", "changeMerchantEmployeeProfile", "registerMerchantEmployee"},
	} {
		for _, endpoint := range []struct {
			method, suffix, operation string
			handle                    func(employeeAccess, http.ResponseWriter, *http.Request)
		}{
			{http.MethodGet, "", route.list, employeeAccess.list},
			{http.MethodGet, "/{id}", route.detail, employeeAccess.detail},
			{http.MethodGet, "/{id}/registration-audit", route.audit, employeeAccess.audit},
			{http.MethodGet, "/{id}/profile-changes", route.history, employeeAccess.history},
			{http.MethodPatch, "/{id}", route.correct, employeeAccess.changeProfile},
			{http.MethodPost, "", route.register, employeeAccess.register},
		} {
			// Each exact path advertises its contracted method set, never
			// the implicit HEAD added by the native HTTP router.
			allowed := http.MethodGet
			switch endpoint.suffix {
			case "":
				allowed = "GET, POST"
			case "/{id}":
				allowed = "GET, PATCH"
			}
			mux.HandleFunc(endpoint.method+" "+route.root+endpoint.suffix, authorize(endpoint.method, allowed, route.merchant, endpoint.operation, endpoint.handle))
		}
	}
}

// All directory reads reject content. Only list admits query selectors.
func listSelectors(r *http.Request) (cursor, endState string, valid bool) {
	if !jsonwire.ReadEmpty(r) {
		return "", "", false
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return "", "", false
	}
	for key, values := range q {
		if len(values) != 1 {
			return "", "", false
		}
		switch key {
		case "cursor":
			cursor = values[0]
			if !recordID.MatchString(cursor) {
				return "", "", false
			}
		case "endState":
			endState = values[0]
			if endState != "NO_END_DATE" && endState != "HAS_END_DATE" {
				return "", "", false
			}
		default:
			return "", "", false
		}
	}
	return cursor, endState, true
}

func recordSelector(r *http.Request) (string, bool) {
	id := r.PathValue("id")
	return id, jsonwire.ReadEmpty(r) && r.URL.RawQuery == "" && recordID.MatchString(id)
}

func (a employeeAccess) list(w http.ResponseWriter, r *http.Request) {
	cursor, endState, valid := listSelectors(r)
	if !valid {
		failure(w, queryInvalid)
		return
	}
	result, err := a.owner.list(r.Context(), cursor, endState)
	a.completeRead(w, r, result, err)
}

func (a employeeAccess) detail(w http.ResponseWriter, r *http.Request) {
	id, valid := recordSelector(r)
	if !valid {
		failure(w, queryInvalid)
		return
	}
	result, err := a.owner.get(r.Context(), id)
	a.completeRead(w, r, result, err)
}

func (a employeeAccess) audit(w http.ResponseWriter, r *http.Request) {
	id, valid := recordSelector(r)
	if !valid {
		failure(w, queryInvalid)
		return
	}
	result, err := a.owner.registrationAudit(r.Context(), id)
	a.completeRead(w, r, result, err)
}

// Successful and not-found reads both require current Identity and employer
// authority, so scope revocation cannot disclose even record existence.
func (a employeeAccess) completeRead(w http.ResponseWriter, r *http.Request, result any, err error) {
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		directoryFailure(w, err)
		return
	}
	if !a.admitKnownResult(w, r.Context()) {
		return
	}
	if errors.Is(err, sql.ErrNoRows) {
		failure(w, employeeNotFound)
		return
	}
	jsonwire.WriteJSON(w, http.StatusOK, result, jsonwire.EmployeeResponse)
}

// Native JSON v2 rejects duplicate and case-variant names, unknown members,
// malformed Unicode and trailing values. Keep historical field normalization
// and the separate persisted request hash representation unchanged.
func registrationInput(w http.ResponseWriter, r *http.Request) (registration, bool) {
	var input registration
	if jsonwire.DecodeObject(w, r, registrationBodyLimit, &input) != nil || !input.valid() {
		return registration{}, false
	}
	return input, true
}

func (a employeeAccess) register(w http.ResponseWriter, r *http.Request) {
	input, valid := registrationInput(w, r)
	if !valid {
		failure(w, registrationInvalid)
		return
	}
	if !a.confirmHTTP(w, r) {
		return
	}
	id, err := a.owner.register(r.Context(), a.actor, input, a.confirm)
	switch {
	case errors.Is(err, identityaccess.ErrUnauthorized), errors.Is(err, identityaccess.ErrForbidden), errors.Is(err, identityaccess.ErrIdentityUnavailable):
		identityFailure(w, err)
	case errors.Is(err, errScope):
		failure(w, scopeForbidden)
	case errors.Is(err, errConflict):
		if a.admitKnownResult(w, r.Context()) {
			failure(w, operationReused)
		}
	case err != nil:
		failure(w, registrationUnconfirmed)
	default:
		if identityErr, scopeErr := a.publication(r.Context()); identityErr != nil || scopeErr != nil {
			failure(w, registrationUnconfirmed)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, map[string]string{"id": id}, jsonwire.EmployeeResponse)
	}
}

func (input *registration) valid() bool {
	date, err := time.Parse(time.DateOnly, input.StartDate)
	return recordID.MatchString(input.OperationID) && err == nil && date.Year() >= 1 &&
		normalizeText(&input.DisplayName, 120) && normalizeText(&input.Department, 80) &&
		normalizeText(&input.JobTitle, 80)
}

func normalizeText(value *string, limit int) bool {
	*value = strings.TrimSpace(*value)
	return *value != "" && utf8.RuneCountInString(*value) <= limit &&
		strings.IndexFunc(*value, func(r rune) bool { return unicode.IsControl(r) || r == utf8.RuneError }) == -1
}

func directoryFailure(w http.ResponseWriter, err error) {
	if errors.Is(err, errScope) {
		failure(w, scopeForbidden)
		return
	}
	failure(w, ownerUnavailable)
}

func identityFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, identityaccess.ErrUnauthorized):
		failure(w, unauthenticated)
	case errors.Is(err, identityaccess.ErrForbidden):
		failure(w, scopeForbidden)
	default:
		failure(w, identityUnavailable)
	}
}

type failureCode string

const (
	unauthenticated         failureCode = "UNAUTHENTICATED"
	scopeForbidden          failureCode = "EMPLOYEE_SCOPE_FORBIDDEN"
	queryInvalid            failureCode = "EMPLOYEE_QUERY_INVALID"
	registrationInvalid     failureCode = "EMPLOYEE_REGISTRATION_INVALID"
	employeeNotFound        failureCode = "EMPLOYEE_NOT_FOUND"
	operationReused         failureCode = "EMPLOYEE_OPERATION_REUSED"
	registrationUnconfirmed failureCode = "EMPLOYEE_REGISTRATION_UNCONFIRMED"
	ownerUnavailable        failureCode = "EMPLOYEE_OWNER_UNAVAILABLE"
	identityUnavailable     failureCode = "IDENTITY_OWNER_UNAVAILABLE"
	profileInvalid          failureCode = "EMPLOYEE_PROFILE_INVALID"
	profileConflict         failureCode = "EMPLOYEE_PROFILE_CONFLICT"
	profileUnconfirmed      failureCode = "EMPLOYEE_PROFILE_UNCONFIRMED"
)

// The owner chooses a stable error code, never an independent HTTP status.
func failure(w http.ResponseWriter, code failureCode) {
	status := http.StatusServiceUnavailable
	switch code {
	case unauthenticated:
		status = http.StatusUnauthorized
	case scopeForbidden:
		status = http.StatusForbidden
	case queryInvalid, registrationInvalid, profileInvalid:
		status = http.StatusBadRequest
	case employeeNotFound:
		status = http.StatusNotFound
	case operationReused, profileConflict:
		status = http.StatusConflict
	case registrationUnconfirmed, profileUnconfirmed, ownerUnavailable, identityUnavailable:
	default:
		code = ownerUnavailable
	}
	jsonwire.WriteJSON(w, status, map[string]failureCode{"code": code}, jsonwire.EmployeeResponse)
}
