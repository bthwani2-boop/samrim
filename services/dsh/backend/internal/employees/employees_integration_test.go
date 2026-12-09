package employees

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

// Deterministic synthetic credentials match Identity's wire format but grant no real authority.
func employeeTestBearer(actor string) string {
	digest := sha256.Sum256([]byte("employee-test:" + actor))
	return base64.RawURLEncoding.EncodeToString(digest[:])
}

func TestCompanyEmployeeDirectoryPostgres(t *testing.T) {
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || os.Getenv("DSH_EMPLOYEES_TEST") != "true" {
		t.Skip("requires explicitly isolated DSH PostgreSQL")
	}
	if os.Getenv("DSH_DB_HOST") != "127.0.0.1" || os.Getenv("REF_POSTGRES_DB") != "bthwani_dsh_regression_test" ||
		os.Getenv("REF_POSTGRES_USER") != "bthwani_dsh_regression_owner" || !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(os.Getenv("REF_POSTGRES_PASSWORD")) {
		t.Fatal("requires the isolated loopback DSH database")
	}
	db, err := ownerschema.OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	testfixture.RequireRegressionPrincipal(t, t.Context(), db)
	suffix := make([]byte, 5)
	if _, err := rand.Read(suffix); err != nil {
		t.Fatal(err)
	}
	schema := "dsh_test_employees_" + hex.EncodeToString(suffix)
	if err := ownerbootstrap.BootstrapFresh(t.Context(), db, schema, filepath.Join("..", "..", "..", "database", "schema")); err != nil {
		t.Fatal(err)
	}
	var revoked atomic.Bool
	identityOwner := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		token := r.Header.Get("Authorization")
		actors := map[string]struct{ id, role string }{
			"Bearer " + employeeTestBearer("hr-current"): {"hr-current", "operator"},
			"Bearer " + employeeTestBearer("no-hr"):      {"no-hr", "operator"},
			"Bearer " + employeeTestBearer("merchant"):   {"merchant", "merchant"},
			"Bearer " + employeeTestBearer("merchant-a"): {"merchant-a", "merchant"},
			"Bearer " + employeeTestBearer("merchant-b"): {"merchant-b", "merchant"},
		}
		actor, known := actors[token]
		if !known || (actor.id == "hr-current" && revoked.Load()) {
			w.Header().Set("WWW-Authenticate", `Bearer realm="identity"`)
			w.WriteHeader(401)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "UNAUTHORIZED"})
			return
		}
		switch r.URL.Path {
		case "/v1/sessions/current":
			_ = json.NewEncoder(w).Encode(map[string]string{"actorId": actor.id, "role": actor.role, "sessionExpiresAt": "2099-01-01T00:00:00Z"})
		case "/v1/operators/me/permissions/hr":
			if actor.id != "hr-current" {
				w.WriteHeader(403)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": "FORBIDDEN"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"actorId": "hr-current", "permission": "hr"})
		default:
			w.WriteHeader(404)
		}
	}))
	defer identityOwner.Close()
	identity, err := identityaccess.NewIdentitySessionHTTP(identityOwner.URL)
	if err != nil {
		t.Fatal(err)
	}
	handler, err := MountRoutes(http.NewServeMux(), t.Context(), db, schema, identity)
	if err != nil {
		t.Fatal(err)
	}
	const root = "/v1/operators/employees"
	const data = `{"operationId":"00000000-0000-0000-0000-000000000001","displayName":"موظف تجريبي","department":"عمليات","jobTitle":"منسق","startDate":"2026-11-22"}`
	request := func(method, path, token, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+employeeTestBearer(token))
		}
		if method != "GET" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	expect := func(method, path, token, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := request(method, path, token, body)
		wantChallenge := ""
		if status == 401 {
			wantChallenge = "Bearer realm=\"dsh\""
		}
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" ||
			w.Header().Get("X-Content-Type-Options") != "nosniff" ||
			w.Header().Get("WWW-Authenticate") != wantChallenge {
			t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, status, w.Body)
		}
		return w
	}
	expect("GET", root, "", "", 401)
	expect("POST", root, "no-hr", data, 403)
	expect("GET", root, "merchant", "", 403)
	expect("GET", root+"?employerId=merchant-a", "hr-current", "", 400)
	expect("POST", root, "hr-current", strings.Replace(data, "2026-11-22", "2026-02-30", 1), 400)
	expect("POST", root, "hr-current", strings.Replace(data, "{", `{"employerId":"merchant-a",`, 1), 400)
	expect("POST", root, "hr-current", strings.Replace(data, "{", "{\"displayName\":\"Other\",", 1), 400)
	expect("POST", root, "hr-current", strings.Replace(data, "displayName", "DisplayName", 1), 400)
	expect("GET", root, "hr-current", "unexpected body", 400)
	expect("GET", root+"?", "hr-current", "", 400)
	empty := expect("GET", root, "hr-current", "", 200)
	if strings.TrimSpace(empty.Body.String()) != `{"items":[],"nextCursor":null}` {
		t.Fatalf("expected the persisted empty state: %s", empty.Body)
	}
	const retries = 8
	var group sync.WaitGroup
	responses := make(chan *httptest.ResponseRecorder, retries)
	for range retries {
		group.Go(func() { responses <- request("POST", root, "hr-current", data) })
	}
	group.Wait()
	close(responses)
	var id string
	for response := range responses {
		var confirmation map[string]string
		if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &confirmation) != nil || !recordID.MatchString(confirmation["id"]) {
			t.Fatalf("registration was not confirmed: %d %s", response.Code, response.Body)
		}
		if id != "" && confirmation["id"] != id {
			t.Fatal("concurrent replay registered a second employee")
		}
		id = confirmation["id"]
	}
	expect("POST", root, "hr-current", strings.Replace(data, "منسق", "مشرف", 1), 409)

	// Independent readback and two additional employer scopes in the disposable schema.
	readback, err := ownerschema.OpenFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	defer readback.Close()
	var records, audits int
	if err := readback.QueryRowContext(t.Context(), `SELECT
		(SELECT count(*) FROM `+schema+`.employees),
		(SELECT count(*) FROM `+schema+`.employee_registration_audit WHERE employee_id=$1 AND acting_actor_id='hr-current')`,
		id).Scan(&records, &audits); err != nil || records != 1 || audits != 1 {
		t.Fatalf("durable records=%d audits=%d: %v", records, audits, err)
	}
	// The owner API and the underlying database must admit the same atomic
	// registration invariant. A privileged fixture cannot create an orphan
	// or rewrite immutable evidence, either.
	if !t.Run("RegistrationAuditAtomicity", func(t *testing.T) {
		assertSQLState := func(query, state string, args ...any) {
			t.Helper()
			_, err := readback.ExecContext(t.Context(), query, args...)
			var failure interface{ SQLState() string }
			if !errors.As(err, &failure) || failure.SQLState() != state {
				t.Fatalf("expected SQLSTATE %s, got %v", state, err)
			}
		}
		assertSQLState("INSERT INTO "+schema+".employees(employer_kind,employer_id,display_name,department,job_title,start_date) VALUES ('COMPANY','bthwani','Orphan','Ops','Staff','2026-01-01')", "23503")
		assertSQLState(`WITH created AS (INSERT INTO `+schema+`.employees
			(employer_kind,employer_id,display_name,department,job_title,start_date)
			VALUES ('MERCHANT','merchant-a','Foreign audit','Ops','Staff','2026-01-01') RETURNING id)
			INSERT INTO `+schema+`.employee_registration_audit
			(employer_kind,employer_id,employee_id,acting_actor_id,operation_id,request_hash)
			SELECT 'MERCHANT','merchant-b',id,'fixture-author','00000000-0000-0000-0000-000000000097',decode(repeat('00',32),'hex') FROM created`, "23503")
		assertSQLState(`INSERT INTO `+schema+`.employee_registration_audit
			(employer_kind,employer_id,employee_id,acting_actor_id,operation_id,request_hash)
			VALUES ('COMPANY','bthwani',$1,'hr-current','00000000-0000-0000-0000-000000000096',decode(repeat('00',32),'hex'))`, "23505", id)
		assertSQLState("UPDATE "+schema+".employee_registration_audit SET recorded_at=now() WHERE employee_id=$1", "P0001", id)
		assertSQLState("DELETE FROM "+schema+".employee_registration_audit WHERE employee_id=$1", "P0001", id)
		assertSQLState("TRUNCATE "+schema+".employee_registration_audit CASCADE", "P0001")
		var total, paired int
		if err := readback.QueryRowContext(t.Context(), `SELECT
			(SELECT count(*) FROM `+schema+`.employees),
			(SELECT count(*) FROM `+schema+`.employees e JOIN `+schema+`.employee_registration_audit a
			ON a.employee_id=e.id AND a.employer_kind=e.employer_kind AND a.employer_id=e.employer_id)`).Scan(&total, &paired); err != nil || total != 1 || paired != 1 {
			t.Fatalf("registration pairing after rejected writes: total=%d paired=%d err=%v", total, paired, err)
		}
	}) {
		t.FailNow()
	}
	const merchantID = "00000000-0000-0000-0000-000000000002"
	// Synthetic foreign-employer prerequisites, not owner API success receipts.
	// Their registration evidence must still obey the actual storage contract.
	_, err = readback.ExecContext(t.Context(), `WITH created AS (
		INSERT INTO `+schema+`.employees
		(id, employer_kind, employer_id, display_name, department, job_title, start_date)
		VALUES ($1,'MERCHANT','merchant-a','Other organization','Support','Staff','2026-01-01'),
		       ('00000000-0000-0000-0000-000000000003','COMPANY','other-company','Other company','Support','Staff','2026-01-01')
		RETURNING id, employer_kind, employer_id)
		INSERT INTO `+schema+`.employee_registration_audit
		(employer_kind,employer_id,employee_id,acting_actor_id,operation_id,request_hash)
		SELECT employer_kind,employer_id,id,
			CASE WHEN employer_kind='MERCHANT' THEN 'merchant-author' ELSE 'other-company-author' END,
			id,decode(repeat('00',32),'hex') FROM created`, merchantID)
	if err != nil {
		t.Fatal(err)
	}
	auditPath := root + "/" + id + "/registration-audit"
	audit := expect("GET", auditPath, "hr-current", "", 200)
	var event registrationEvent
	var recorded time.Time
	if err = readback.QueryRowContext(t.Context(), `SELECT recorded_at FROM `+schema+`.employee_registration_audit WHERE employee_id=$1`, id).Scan(&recorded); err != nil {
		t.Fatal(err)
	}
	if json.Unmarshal(audit.Body.Bytes(), &event) != nil || event.EmployeeID != id || event.RegisteredByActorID != "hr-current" ||
		event.RecordedAt != recorded.UTC().Format(time.RFC3339Nano) || strings.Contains(audit.Body.String(), "requestHash") ||
		strings.Contains(audit.Body.String(), "operationId") {
		t.Fatalf("invalid registration audit readback: %s", audit.Body)
	}
	expect("GET", auditPath+"?employerId=merchant-a", "hr-current", "", 400)
	expect("GET", auditPath, "hr-current", "unexpected body", 400)
	expect("GET", auditPath, "", "", 401)
	expect("GET", auditPath, "no-hr", "", 403)
	expect("GET", auditPath, "merchant", "", 403)
	expect("GET", root+"/"+merchantID+"/registration-audit", "hr-current", "", 404)
	expect("GET", root+"/00000000-0000-0000-0000-000000000003/registration-audit", "hr-current", "", 404)
	expect("GET", root+"/"+merchantID, "hr-current", "", 404)
	expect("GET", root+"/00000000-0000-0000-0000-000000000003", "hr-current", "", 404)
	expect("GET", root+"/"+id, "hr-current", "unexpected body", 400)
	expect("GET", root+"/"+id+"?", "hr-current", "", 400)
	detail := expect("GET", root+"/"+id, "hr-current", "", 200)
	var record employee
	if json.Unmarshal(detail.Body.Bytes(), &record) != nil || record.ID != id || record.JobTitle != "منسق" {
		t.Fatalf("incorrect employee owner readback: %s", detail.Body)
	}
	list := expect("GET", root, "hr-current", "", 200)
	var shown page
	if json.Unmarshal(list.Body.Bytes(), &shown) != nil || len(shown.Items) != 1 || shown.Items[0].ID != id {
		t.Fatalf("company list was not scoped: %s", list.Body)
	}
	// Identity may revoke a session or HR grant while the real PostgreSQL
	// list/detail query is in progress. Never disclose its completed result.
	for _, tc := range []struct {
		name         string
		path         string
		grantRevoked bool
		want         int
	}{
		{"list session revoked", root, false, 401},
		{"detail session revoked", root + "/" + id, false, 401},
		{"list HR grant revoked", root, true, 403},
		{"detail HR grant revoked", root + "/" + id, true, 403},
		{"audit session revoked", auditPath, false, 401},
		{"audit HR grant revoked", auditPath, true, 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			transition := &employeeReadTransition{grantRevoked: tc.grantRevoked}
			protected, err := MountRoutes(http.NewServeMux(), t.Context(), db, schema, transition)
			if err != nil {
				t.Fatal(err)
			}
			request := httptest.NewRequest(http.MethodGet, tc.path, nil)
			request.Header.Set("Authorization", "Bearer "+employeeTestBearer("hr-current"))
			response := httptest.NewRecorder()
			protected.ServeHTTP(response, request)
			if response.Code != tc.want || transition.calls.Load() != 2 ||
				strings.Contains(response.Body.String(), "موظف تجريبي") ||
				strings.Contains(response.Body.String(), "registeredByActorId") {
				t.Fatalf("revoked read leaked owner data: status=%d calls=%d body=%s",
					response.Code, transition.calls.Load(), response.Body.String())
			}
		})
	}
	// The same canonical employee engine now admits the individual merchant
	// proprietor, but never a delegated staff account or another owner.
	for _, query := range []string{
		"INSERT INTO " + schema + ".service_cities(id,active) VALUES ('sanaa',true)",
		"INSERT INTO " + schema + ".verticals(id,active) VALUES ('grocery',true)",
		"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES " +
			"('staff-store-a','merchant-a','sanaa','grocery','MARKETPLACE','A',false)," +
			"('staff-store-a2','merchant-a','sanaa','grocery','DIRECT','A2',false)," +
			"('staff-store-b','merchant-b','sanaa','grocery','DIRECT','B',false)",
	} {
		if _, err = readback.ExecContext(t.Context(), query); err != nil {
			t.Fatal(err)
		}
	}
	const aRoot = "/v1/stores/staff-store-a/employees"
	const a2Root = "/v1/stores/staff-store-a2/employees"
	const bRoot = "/v1/stores/staff-store-b/employees"
	expect("GET", aRoot, "", "", 401)
	expect("GET", aRoot, "hr-current", "", 403)
	expect("GET", aRoot, "merchant", "", 403)
	expect("GET", aRoot, "merchant-b", "", 403)
	expect("GET", aRoot+"?employerId=merchant-b", "merchant-a", "", 400)
	expect("GET", aRoot+"/"+id, "merchant-a", "", 404)
	expect("GET", bRoot+"/"+merchantID, "merchant-b", "", 404)
	expect("GET", aRoot+"/"+merchantID, "merchant-a", "", 200)
	expect("GET", aRoot+"/"+merchantID+"/registration-audit", "merchant-a", "", 200)
	expect("GET", bRoot+"/"+merchantID+"/registration-audit", "merchant-b", "", 404)
	expect("POST", bRoot, "merchant-a", data, 403)
	expect("POST", aRoot, "merchant-a", strings.Replace(data, "{", `{"employerId":"merchant-b",`, 1), 400)

	// The same operation ID remains scoped by employer and actor, even when
	// the proprietor reopens the directory using a second owned Store.
	expect("POST", aRoot, "merchant-a", strings.Replace(data, "{", "{\"displayName\":\"Other\",", 1), 400)
	expect("POST", aRoot, "merchant-a", strings.Replace(data, "displayName", "DisplayName", 1), 400)
	expect("GET", aRoot, "merchant-a", "unexpected body", 400)
	expect("GET", aRoot+"/"+merchantID, "merchant-a", "unexpected body", 400)
	expect("GET", aRoot+"/"+merchantID+"/registration-audit", "merchant-a", "unexpected body", 400)
	merchantPost := strings.Replace(data, "موظف تجريبي", "موظف المتجر", 1)
	var firstID map[string]string
	if err = json.Unmarshal(expect("POST", aRoot, "merchant-a", merchantPost, 200).Body.Bytes(), &firstID); err != nil {
		t.Fatal(err)
	}
	created := firstID["id"]
	if !recordID.MatchString(created) || created == id || created == merchantID {
		t.Fatal("invalid merchant registration ID")
	}
	if err = json.Unmarshal(expect("POST", a2Root, "merchant-a", merchantPost, 200).Body.Bytes(), &firstID); err != nil || firstID["id"] != created {
		t.Fatal("replay across owned stores created another employee")
	}
	expect("POST", aRoot, "merchant-a", strings.Replace(merchantPost, "منسق", "مشرف", 1), 409)
	expect("GET", a2Root+"/"+created, "merchant-a", "", 200)
	expect("GET", bRoot+"/"+created, "merchant-b", "", 404)
	expect("GET", root+"/"+created, "hr-current", "", 404)
	var count, auditCount int
	if err = readback.QueryRowContext(t.Context(), "SELECT count(*) FROM "+schema+".employees WHERE employer_kind='MERCHANT' AND employer_id='merchant-a' AND id=$1", created).Scan(&count); err != nil || count != 1 {
		t.Fatalf("merchant record readback %d: %v", count, err)
	}
	if err = readback.QueryRowContext(t.Context(), "SELECT count(*) FROM "+schema+".employee_registration_audit WHERE employer_kind='MERCHANT' AND employer_id='merchant-a' AND acting_actor_id='merchant-a' AND employee_id=$1", created).Scan(&auditCount); err != nil || auditCount != 1 {
		t.Fatalf("merchant audit readback %d: %v", auditCount, err)
	}
	var bCreated map[string]string
	if err = json.Unmarshal(expect("POST", bRoot, "merchant-b", merchantPost, 200).Body.Bytes(), &bCreated); err != nil || bCreated["id"] == created {
		t.Fatal("different employer did not receive independent ID")
	}
	expect("GET", aRoot+"/"+bCreated["id"], "merchant-a", "", 404)
	expect("GET", bRoot+"/"+bCreated["id"], "merchant-b", "", 200)

	// Every employee operation must use the same admitted owner transaction,
	// including final employer confirmation. A pooled session containing a
	// temporary namespace is not admitted even if the owner tables exist.
	if !t.Run("EmployeeOwnerNamespaceAdmission", func(t *testing.T) {
		probe, err := ownerschema.OpenFromEnvironment()
		if err != nil {
			t.Fatal(err)
		}
		defer probe.Close()
		probe.SetMaxOpenConns(1)
		probe.SetMaxIdleConns(1)
		testfixture.RequireRegressionPrincipal(t, t.Context(), probe)
		if _, err = probe.ExecContext(t.Context(), "CREATE TEMP TABLE employee_namespace_probe(id integer)"); err != nil {
			t.Fatal(err)
		}
		var temporary bool
		if err = probe.QueryRowContext(t.Context(), "SELECT pg_catalog.pg_my_temp_schema()<>0").Scan(&temporary); err != nil || !temporary {
			t.Fatalf("temporary namespace not established: %v", err)
		}
		protected, err := MountRoutes(http.NewServeMux(), t.Context(), probe, schema, identity)
		if err != nil {
			t.Fatal(err)
		}
		for _, scope := range []struct{ kind, employer, store, path, actor, id, body string }{
			{"COMPANY", "bthwani", "", root, "hr-current", id, data},
			{"MERCHANT", "merchant-a", "staff-store-a", aRoot, "merchant-a", created, merchantPost},
		} {
			t.Run(scope.kind, func(t *testing.T) {
				dir := directory{db: probe, schema: schema, scope: employerScope{kind: scope.kind, id: scope.employer, storeID: scope.store}}
				if err := dir.verifyScope(t.Context()); err == nil {
					t.Error("temporary namespace admitted employer readback")
				}
				operation := strings.Replace(scope.body, "00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000098", 1)
				change := `{"expectedVersion":1,"profile":{"displayName":"namespace probe","department":"Operations","jobTitle":"Coordinator"},"reason":"synthetic namespace proof"}`
				for _, tc := range []struct{ method, path, body string }{
					{"GET", scope.path, ""},
					{"GET", scope.path + "/" + scope.id, ""},
					{"GET", scope.path + "/" + scope.id + "/registration-audit", ""},
					{"GET", scope.path + "/" + scope.id + "/profile-changes", ""},
					{"POST", scope.path, operation},
					{"PATCH", scope.path + "/" + scope.id, change},
				} {
					req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
					req.Header.Set("Authorization", "Bearer "+employeeTestBearer(scope.actor))
					if tc.method != "GET" {
						req.Header.Set("Content-Type", "application/json")
					}
					w := httptest.NewRecorder()
					protected.ServeHTTP(w, req)
					if w.Code != http.StatusServiceUnavailable {
						t.Errorf("%s %s admitted inadmissible connection: %d", tc.method, scope.kind, w.Code)
					}
				}
				var writes, version, changes int
				if err := readback.QueryRowContext(t.Context(), "SELECT count(*) FROM "+schema+".employee_registration_audit WHERE employer_kind=$1 AND employer_id=$2 AND operation_id='00000000-0000-0000-0000-000000000098'", scope.kind, scope.employer).Scan(&writes); err != nil || writes != 0 {
					t.Errorf("unexpected registration effect: %d %v", writes, err)
				}
				if err := readback.QueryRowContext(t.Context(), "SELECT profile_version,(SELECT count(*) FROM "+schema+".employee_profile_changes WHERE employee_id=$1) FROM "+schema+".employees WHERE id=$1", scope.id).Scan(&version, &changes); err != nil || version != 1 || changes != 0 {
					t.Errorf("unexpected profile effect: version=%d changes=%d %v", version, changes, err)
				}
			})
		}
	}) {
		t.FailNow()
	}

	// The conflict is itself private operation evidence. A withdrawn session
	// must not discover that its earlier operation ID has a different payload.
	if !t.Run("RegistrationConflictAuthority", func(t *testing.T) {
		for _, scope := range []struct {
			path, body, actor string
			role              identityaccess.ActorRole
		}{
			{root, data, "hr-current", identityaccess.OperatorRole},
			{aRoot, merchantPost, "merchant-a", identityaccess.MerchantRole},
		} {
			changed := strings.Replace(scope.body, "منسق", "مشرف", 1)
			transition := &employeeConflictTransition{actor: identityaccess.VerifiedActor{Subject: scope.actor, Role: scope.role}}
			protected, err := MountRoutes(http.NewServeMux(), t.Context(), db, schema, transition)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodPost, scope.path, strings.NewReader(changed))
			req.Header.Set("Authorization", "Bearer "+employeeTestBearer(scope.actor))
			req.Header.Set("Content-Type", "application/json")
			w := httptest.NewRecorder()
			protected.ServeHTTP(w, req)
			if w.Code != http.StatusUnauthorized || transition.calls.Load() != 3 || strings.Contains(w.Body.String(), "EMPLOYEE_OPERATION_REUSED") {
				t.Errorf("private conflict escaped current authority: role=%s status=%d calls=%d", scope.role, w.Code, transition.calls.Load())
			}
		}
	}) {
		t.FailNow()
	}

	// A revocation before the owner commit must roll back both the
	// employment record and immutable registration audit.
	revokedData := strings.Replace(merchantPost, "00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000099", 1)
	revokedWrite := &merchantEmployeeWriteTransition{}
	revokedHandler, e := MountRoutes(http.NewServeMux(), t.Context(), db, schema, revokedWrite)
	if e != nil {
		t.Fatal(e)
	}
	writeReq := httptest.NewRequest(http.MethodPost, aRoot, strings.NewReader(revokedData))
	writeReq.Header.Set("Authorization", "Bearer "+employeeTestBearer("synthetic"))
	writeReq.Header.Set("Content-Type", "application/json")
	writeResp := httptest.NewRecorder()
	revokedHandler.ServeHTTP(writeResp, writeReq)
	if writeResp.Code != 401 || revokedWrite.calls.Load() != 3 {
		t.Fatalf("revoked write: %d %s", writeResp.Code, writeResp.Body)
	}
	if err = readback.QueryRowContext(t.Context(), "SELECT count(*) FROM "+schema+".employee_registration_audit WHERE employer_kind='MERCHANT' AND employer_id='merchant-a' AND operation_id='00000000-0000-0000-0000-000000000099'").Scan(&auditCount); err != nil || auditCount != 0 {
		t.Fatalf("revoked write audit persisted: %d %v", auditCount, err)
	}
	if err = readback.QueryRowContext(t.Context(), "SELECT count(*) FROM "+schema+".employees WHERE employer_kind='MERCHANT' AND employer_id='merchant-a'").Scan(&count); err != nil || count != 2 {
		t.Fatalf("revoked write employee persisted: %d %v", count, err)
	}

	// An ownership change during a read must suppress the earlier result.
	transition := &merchantEmployeeReadTransition{
		afterRead: func() error {
			_, e := readback.ExecContext(t.Context(), "UPDATE "+schema+".stores SET owner_actor_id='merchant-b' WHERE id='staff-store-a'")
			return e
		},
	}
	transitionHandler, e := MountRoutes(http.NewServeMux(), t.Context(), db, schema, transition)
	if e != nil {
		t.Fatal(e)
	}
	req := httptest.NewRequest(http.MethodGet, aRoot+"/"+created, nil)
	req.Header.Set("Authorization", "Bearer "+employeeTestBearer("synthetic"))
	response := httptest.NewRecorder()
	transitionHandler.ServeHTTP(response, req)
	if response.Code != 403 || strings.Contains(response.Body.String(), "موظف المتجر") {
		t.Fatalf("ownership change disclosed prior data: %d %s", response.Code, response.Body)
	}
	expect("GET", aRoot, "merchant-a", "", 403)
	expect("GET", a2Root+"/"+created, "merchant-a", "", 200)
	expect("GET", aRoot+"/"+created, "merchant-b", "", 404)

	t.Run("RecordedEmploymentEndFilter", func(t *testing.T) {
		// Only disposable owner fixtures. No new employment transition or permission.
		if _, err := readback.ExecContext(t.Context(), "UPDATE "+schema+".employees SET end_date='2027-01-01' WHERE id IN ($1,$2)", id, merchantID); err != nil {
			t.Fatal(err)
		}
		if _, err := readback.ExecContext(t.Context(), `WITH created AS (
			INSERT INTO `+schema+`.employees(id,employer_kind,employer_id,display_name,department,job_title,start_date)
			SELECT ('00000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'COMPANY','bthwani','Synthetic '||n,'Ops','Staff','2026-01-01'
			FROM generate_series(100,130) n RETURNING id,employer_kind,employer_id)
			INSERT INTO `+schema+`.employee_registration_audit
			(employer_kind,employer_id,employee_id,acting_actor_id,operation_id,request_hash)
			SELECT employer_kind,employer_id,id,'pagination-fixture',id,decode(repeat('00',32),'hex') FROM created`); err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			name, path, token, expectedID string
			count                         int
			end                           bool
		}{
			{"company recorded end", root + "?endState=HAS_END_DATE", "hr-current", id, 1, true},
			{"company open page", root + "?endState=NO_END_DATE", "hr-current", "", 30, false},
			{"merchant recorded end", a2Root + "?endState=HAS_END_DATE", "merchant-a", merchantID, 1, true},
			{"merchant open", a2Root + "?endState=NO_END_DATE", "merchant-a", created, 1, false},
			{"other merchant empty", bRoot + "?endState=HAS_END_DATE", "merchant-b", "", 0, true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				w := request("GET", tc.path, tc.token, "")
				var got page
				if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &got) != nil || len(got.Items) != tc.count {
					t.Fatalf("filter status=%d result=%s", w.Code, w.Body)
				}
				for _, item := range got.Items {
					if (item.EndDate != nil) != tc.end || (tc.expectedID != "" && item.ID != tc.expectedID) {
						t.Fatalf("unexpected item %v", item)
					}
				}
				if tc.count == 30 {
					if got.NextCursor == nil {
						t.Fatal("missing continuation")
					}
					next := request("GET", root+"?cursor="+*got.NextCursor+"&endState=NO_END_DATE", "hr-current", "")
					var rest page
					if next.Code != 200 || json.Unmarshal(next.Body.Bytes(), &rest) != nil || len(rest.Items) != 1 || rest.Items[0].ID <= *got.NextCursor || rest.Items[0].EndDate != nil || rest.NextCursor != nil {
						t.Fatalf("bad continuation %d %s", next.Code, next.Body)
					}
				} else if got.NextCursor != nil {
					t.Fatal("unexpected continuation")
				}
			})
		}
		for _, tc := range []struct {
			path, token string
			status      int
		}{
			{root + "?endState=ACTIVE", "hr-current", 400},
			{root + "?endState=", "hr-current", 400},
			{root + "?endState=NO_END_DATE&", "hr-current", 400},
			{root + "?&", "hr-current", 400},
			{root + "?endState=HAS_END_DATE&endState=NO_END_DATE", "hr-current", 400},
			{root + "?endState=HAS_END_DATE&employerId=merchant-a", "hr-current", 400},
			{root + "?endState=HAS_END_DATE&cursor=bad", "hr-current", 400},
			{root + "?endState=HAS_END_DATE", "no-hr", 403},
			{a2Root + "?endState=NO_END_DATE", "merchant-b", 403},
			{root + "/" + id + "?endState=HAS_END_DATE", "hr-current", 400},
		} {
			w := request("GET", tc.path, tc.token, "")
			if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
				t.Errorf("unexpected filter result %s: %d %s", tc.path, w.Code, w.Body)
			}
		}
	})

	t.Run("VersionedProfileCorrection", func(t *testing.T) {
		path := root + "/" + id
		initial := expect("GET", path, "hr-current", "", 200)
		var original employee
		if json.Unmarshal(initial.Body.Bytes(), &original) != nil || original.Version != 1 {
			t.Fatal("initial version", initial.Body.String())
		}
		change := profileChange{ExpectedVersion: 1, Profile: profileFields{DisplayName: "Corrected employee", Department: "Operations", JobTitle: "Coordinator"}, Reason: "Corrected registration"}
		payload := func(c profileChange) string {
			b, e := json.Marshal(c)
			if e != nil {
				t.Fatal(e)
			}
			return string(b)
		}
		body := payload(change)
		results := make(chan *httptest.ResponseRecorder, 8)
		for i := 0; i < 8; i++ {
			go func() { results <- request("PATCH", path, "hr-current", body) }()
		}
		var first profileEvent
		for i := 0; i < 8; i++ {
			w := <-results
			var event profileEvent
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &event) != nil || event.Version != 2 || event.After != change.Profile || event.Reason != change.Reason || event.EmployeeID != id || event.ChangedByActorID != "hr-current" || event.Before != (profileFields{DisplayName: original.DisplayName, Department: original.Department, JobTitle: original.JobTitle}) {
				t.Fatalf("concurrent receipt %d %s", w.Code, w.Body)
			}
			if _, err := time.Parse(time.RFC3339Nano, event.RecordedAt); err != nil {
				t.Fatalf("invalid recorded event time: %v", err)
			}
			if i == 0 {
				first = event
			} else if event != first {
				t.Fatal("replay differs")
			}
		}
		var version, count int64
		if err := readback.QueryRowContext(t.Context(), "SELECT profile_version,(SELECT count(*) FROM "+schema+".employee_profile_changes WHERE employee_id=$1) FROM "+schema+".employees WHERE id=$1", id).Scan(&version, &count); err != nil || version != 2 || count != 1 {
			t.Fatalf("durability %d %d %v", version, count, err)
		}
		conflict := change
		conflict.Reason = "different reason"
		expect("PATCH", path, "hr-current", payload(conflict), 409)
		conflict = change
		conflict.ExpectedVersion = 2
		expect("PATCH", path, "hr-current", payload(conflict), 409)
		expect("PATCH", root+"/"+merchantID, "hr-current", body, 404)
		expect("PATCH", a2Root+"/"+id, "merchant-a", body, 404)
		expect("PATCH", a2Root+"/"+created, "merchant-b", body, 403)
		expect("GET", root+"/"+merchantID+"/profile-changes", "hr-current", "", 404)
		for v := int64(2); v <= 32; v++ {
			next := change
			next.ExpectedVersion = v
			next.Profile.JobTitle = "Role " + strconv.FormatInt(v, 10)
			expect("PATCH", path, "hr-current", payload(next), 200)
		}
		replay := expect("PATCH", path, "hr-current", body, 200)
		var old profileEvent
		if json.Unmarshal(replay.Body.Bytes(), &old) != nil || old != first {
			t.Fatal("original replay lost")
		}
		history := expect("GET", path+"/profile-changes", "hr-current", "", 200)
		var page profileHistoryPage
		if json.Unmarshal(history.Body.Bytes(), &page) != nil || len(page.Items) != 30 || page.Items[0].Version != 33 || page.NextBeforeVersion == nil || *page.NextBeforeVersion != 4 {
			t.Fatalf("history %s", history.Body)
		}
		more := expect("GET", path+"/profile-changes?beforeVersion=4", "hr-current", "", 200)
		if json.Unmarshal(more.Body.Bytes(), &page) != nil || len(page.Items) != 2 || page.Items[0].Version != 3 || page.Items[1] != first || page.NextBeforeVersion != nil {
			t.Fatalf("continuation %s", more.Body)
		}
		if _, err := readback.ExecContext(t.Context(), "UPDATE "+schema+".employees SET display_name='Unlogged',profile_version=profile_version+1 WHERE id=$1", id); err == nil {
			t.Fatal("unaudited profile update accepted")
		}
		if _, err := readback.ExecContext(t.Context(), "DELETE FROM "+schema+".employee_profile_changes WHERE employee_id=$1", id); err == nil {
			t.Fatal("audit deletion accepted")
		}
		if err := readback.QueryRowContext(t.Context(), "SELECT profile_version FROM "+schema+".employees WHERE id=$1", id).Scan(&version); err != nil || version != 33 {
			t.Fatalf("version after rejected write %d %v", version, err)
		}
		expect("PATCH", a2Root+"/"+created, "merchant-a", body, 200)
		expect("GET", a2Root+"/"+created+"/profile-changes", "merchant-a", "", 200)
		expect("GET", aRoot+"/"+created+"/profile-changes", "merchant-a", "", 403)
	})
	revoked.Store(true)
	expect("GET", root+"/"+id, "hr-current", "", 401)
	expect("POST", root, "hr-current", data, 401)
}

// The first session and permission check passes; the second decision changes
// only after the DSH owner has completed its read.
type employeeReadTransition struct {
	calls        atomic.Int32
	grantRevoked bool
}

func (identity *employeeReadTransition) ResolveCurrentSession(_ context.Context, _ string) (identityaccess.VerifiedActor, error) {
	if identity.calls.Add(1) > 1 && !identity.grantRevoked {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return identityaccess.VerifiedActor{Subject: "hr-current", Role: identityaccess.OperatorRole}, nil
}

func (identity *employeeReadTransition) RequireOperatorPermission(_ context.Context, _, _, _ string) error {
	if identity.grantRevoked && identity.calls.Load() > 1 {
		return identityaccess.ErrForbidden
	}
	return nil
}

type merchantEmployeeReadTransition struct {
	calls     atomic.Int32
	afterRead func() error
}

func (i *merchantEmployeeReadTransition) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	if i.calls.Add(1) == 2 {
		if err := i.afterRead(); err != nil {
			return identityaccess.VerifiedActor{}, err
		}
	}
	return identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, nil
}

func (*merchantEmployeeReadTransition) RequireOperatorPermission(context.Context, string, string, string) error {
	return identityaccess.ErrForbidden
}

type merchantEmployeeWriteTransition struct{ calls atomic.Int32 }

func (i *merchantEmployeeWriteTransition) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	if i.calls.Add(1) >= 3 {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, nil
}
func (*merchantEmployeeWriteTransition) RequireOperatorPermission(context.Context, string, string, string) error {
	return identityaccess.ErrForbidden
}

type employeeConflictTransition struct {
	actor identityaccess.VerifiedActor
	calls atomic.Int32
}

func (i *employeeConflictTransition) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	if i.calls.Add(1) >= 3 {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return i.actor, nil
}
func (*employeeConflictTransition) RequireOperatorPermission(context.Context, string, string, string) error {
	return nil
}
