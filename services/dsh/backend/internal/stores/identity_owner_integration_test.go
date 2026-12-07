package stores

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"reflect"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/catalog"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/policies"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

// Tests the actual separate Identity process and the DSH HTTP/PostgreSQL owners.
// All identities and Store rows are synthetic. This DOES NOT prove phone login,
// browser clients, checkout, WLT or shared/production deployment.
func TestIsolatedRealIdentityAndDshAvailability(t *testing.T) {
	identityBinary := os.Getenv("BTHWANI_IDENTITY_TEST_BINARY")
	sqlDir := os.Getenv("BTHWANI_IDENTITY_TEST_SQL_DIR")
	joinedIdentityURL := os.Getenv("BTHWANI_JOINED_IDENTITY_DATABASE_URL")
	if os.Getenv("BTHWANI_DSH_TEST_DATABASE_URL") == "" && identityBinary == "" && sqlDir == "" && joinedIdentityURL == "" {
		t.Skip("NOT_RUN: dedicated orderability PostgreSQL and real Identity executable not configured")
	}
	if os.Getenv("BTHWANI_DSH_TEST_DATABASE_URL") == "" || identityBinary != "/agent02/bin/identity" || sqlDir != "/agent02/services/identity/database/schema" || joinedIdentityURL == "" {
		t.Fatal("refusing incomplete or non-canonical joined fixture")
	}
	db, ctx, dshSchema, dsn := testfixture.OrderabilityFixture(t, "joined", 65*time.Second)
	db.SetMaxOpenConns(8)
	identityDB, identityDSN := testfixture.OpenJoinedIdentity(t)
	identityDB.SetMaxOpenConns(8)
	var random [8]byte
	if _, err := rand.Read(random[:]); err != nil {
		t.Fatal("fixture entropy unavailable")
	}
	suffix := hex.EncodeToString(random[:])
	identitySchema := "identity_test_a02_" + suffix
	testfixture.Fresh(t, ctx, identityDB, "identity", identitySchema, sqlDir)
	t.Cleanup(func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if _, err := identityDB.ExecContext(cleanup, "DROP SCHEMA "+identitySchema+" CASCADE"); err != nil {
			t.Error("Identity fixture cleanup failed")
		}
	})
	var err error

	merchantA, merchantB := "merchant-a-"+suffix, "merchant-b-"+suffix
	customer, operator := "customer-"+suffix, "operator-"+suffix
	for _, actor := range []struct{ id, role string }{{merchantA, "merchant"}, {merchantB, "merchant"}, {customer, "customer"}, {operator, "operator"}} {
		if _, err = identityDB.ExecContext(ctx, "INSERT INTO "+identitySchema+".actors(id,status) VALUES($1,'ACTIVE')", actor.id); err != nil {
			t.Fatal(err)
		}
		if _, err = identityDB.ExecContext(ctx, "INSERT INTO "+identitySchema+".actor_roles(actor_id,role,status) VALUES($1,$2,'ACTIVE')", actor.id, actor.role); err != nil {
			t.Fatal(err)
		}
	}
	// Only the synthetic Identity verifier marks this test Customer verified.
	// Merchant admission must still convey no DSH Store rights by itself.
	if _, err = identityDB.ExecContext(ctx, "UPDATE "+identitySchema+".actors SET verified_at=now() WHERE id=$1", customer); err != nil {
		t.Fatal(err)
	}
	issue := func(actor, role string) (string, []byte) {
		t.Helper()
		secret := make([]byte, 32)
		if _, e := rand.Read(secret); e != nil {
			t.Fatal(e)
		}
		digest := sha256.Sum256(secret)
		if _, e := identityDB.ExecContext(ctx, "INSERT INTO "+identitySchema+".auth_sessions(token_digest,actor_id,role,actor_version,role_version,expires_at) VALUES($1,$2,$3,1,1,$4)", digest[:], actor, role, time.Now().UTC().Add(time.Hour)); e != nil {
			t.Fatal(e)
		}
		return base64.RawURLEncoding.EncodeToString(secret), digest[:]
	}
	tokenA, digestA := issue(merchantA, "merchant")
	tokenB, _ := issue(merchantB, "merchant")
	tokenCustomer, _ := issue(customer, "customer")
	tokenOperator, _ := issue(operator, "operator")
	city := "city-a02-" + suffix
	store := "store-a02-" + suffix
	for _, query := range []string{
		"INSERT INTO " + dshSchema + ".service_cities(id,active,timezone_name) VALUES($1,true,'Asia/Aden')",
	} {
		if _, err = db.ExecContext(ctx, query, city); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+dshSchema+".verticals(id,active) VALUES('grocery',true) ON CONFLICT(id) DO NOTHING"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+dshSchema+".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES($1,$2,$3,'grocery','MARKETPLACE','Synthetic Store',false)", store, merchantA, city); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+dshSchema+".store_operational_limits(city_id,max_pause_seconds,max_preparation_minutes,version,changed_by_actor,change_reason) VALUES($1,3600,90,1,$2,'Isolated test')", city, operator); err != nil {
		t.Fatal(err)
	}

	proc := exec.CommandContext(ctx, identityBinary)
	proc.Env = append(os.Environ(), "BTHWANI_ISOLATED_TEST_MODE=true", "BTHWANI_ISOLATED_CONTAINER_MODE=false", "IDENTITY_DB_SCHEMA="+identitySchema,
		"IDENTITY_TEST_DATABASE_URL="+identityDSN, "IDENTITY_DEV_LISTEN_ADDR=127.0.0.1:13302")
	proc.Stdout, proc.Stderr = io.Discard, io.Discard
	if err = proc.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = proc.Process.Kill(); _ = proc.Wait() }()
	identityURL := "http://127.0.0.1:13302"
	ready := false
	for start := time.Now(); time.Since(start) < 5*time.Second; {
		r, e := http.NewRequestWithContext(ctx, http.MethodGet, identityURL+"/v1/sessions/current", nil)
		if e != nil {
			t.Fatal(e)
		}
		r.Header.Set("Authorization", "Bearer "+tokenA)
		response, e := (&http.Client{Timeout: 300 * time.Millisecond}).Do(r)
		if e == nil {
			_ = response.Body.Close()
			if response.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(60 * time.Millisecond)
	}
	if !ready {
		t.Fatal("real Identity process did not verify isolated session")
	}
	identity, err := identityaccess.NewIdentitySessionHTTP(identityURL)
	if err != nil {
		t.Fatal(err)
	}
	grants, err := NewPostgresRepository(db, dshSchema)
	if err != nil {
		t.Fatal(err)
	}
	policySource, err := policies.NewPostgresPolicySource(db, dshSchema)
	if err != nil {
		t.Fatal(err)
	}
	repo, err := NewPostgresRepository(db, dshSchema)
	if err != nil {
		t.Fatal(err)
	}
	svc, err := NewAvailabilityService(identity, grants, policySource, repo)
	if err != nil {
		t.Fatal(err)
	}
	mux, err := MountAvailabilityRoutes(http.NewServeMux(), svc)
	if err != nil {
		t.Fatal(err)
	}
	t.Run("Financial standing", func(t *testing.T) {
		verifyFinancialStanding(t, ctx, db, identityDB, identity, grants, identitySchema, dshSchema, operator, merchantA, merchantB, tokenOperator, tokenA, store)
	})
	t.Run("Commerce vertical lifecycle", func(t *testing.T) {
		verifyVerticalLifecycle(t, ctx, db, identityDB, identity, identitySchema, dshSchema, operator, tokenOperator, tokenA, tokenCustomer)
	})
	dshServer := httptest.NewServer(mux)
	defer dshServer.Close()
	cityPolicyHandler, err := policies.MountCityPolicyRoutes(http.NewServeMux(), identity, policySource, policySource)
	if err != nil {
		t.Fatal(err)
	}
	cityPolicyServer := httptest.NewServer(cityPolicyHandler)
	defer cityPolicyServer.Close()
	readCityPolicy := func(bearer, cityID string) (int, []byte) {
		t.Helper()
		req, e := http.NewRequestWithContext(ctx, http.MethodGet,
			cityPolicyServer.URL+"/v1/operators/cities/"+cityID+"/store-availability-policy", nil)
		if e != nil {
			t.Fatal(e)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		response, e := cityPolicyServer.Client().Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		var encoded bytes.Buffer
		if _, e = encoded.ReadFrom(response.Body); e != nil {
			t.Fatal(e)
		}
		return response.StatusCode, encoded.Bytes()
	}
	writeCityPolicy := func(token, cityID, opID string, expectedVersion int64, pause, prep int) (int, []byte) {
		t.Helper()
		payload, e := json.Marshal(map[string]any{
			"operationId": opID, "expectedVersion": expectedVersion,
			"maxPauseSeconds": pause, "maxPreparationMinutes": prep,
			"reason": "Isolated policy via real Identity",
		})
		if e != nil {
			t.Fatal(e)
		}
		req, e := http.NewRequestWithContext(ctx, http.MethodPatch,
			cityPolicyServer.URL+"/v1/operators/cities/"+cityID+"/store-availability-policy", bytes.NewReader(payload))
		if e != nil {
			t.Fatal(e)
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		response, e := cityPolicyServer.Client().Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		var result bytes.Buffer
		if _, e = result.ReadFrom(response.Body); e != nil {
			t.Fatal(e)
		}
		return response.StatusCode, result.Bytes()
	}
	path := "/v1/stores/" + store + "/availability"
	request := func(method, token string, payload []byte) (int, []byte) {
		t.Helper()
		req, e := http.NewRequestWithContext(ctx, method, dshServer.URL+path, bytes.NewReader(payload))
		if e != nil {
			t.Fatal(e)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if method == http.MethodPatch {
			req.Header.Set("Content-Type", "application/json")
		}
		res, e := dshServer.Client().Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer res.Body.Close()
		var body bytes.Buffer
		if _, e = body.ReadFrom(res.Body); e != nil {
			t.Fatal(e)
		}
		return res.StatusCode, body.Bytes()
	}
	// An untouched Store is readable through the actual owner contract. It is
	// unconfigured, not a fabricated all-day schedule or an invalid timezone.
	initialStatus, initialBody := request(http.MethodGet, tokenA, nil)
	var initial Snapshot
	if err := json.Unmarshal(initialBody, &initial); err != nil || initialStatus != http.StatusOK ||
		initial.Timezone != "Asia/Aden" || initial.Weekly != nil || initial.Version != 1 {
		t.Fatalf("untouched Store owner read does not match the client contract: %d %s, %v", initialStatus, initialBody, err)
	}
	var implicitWrites int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+".store_operational_availability WHERE store_id=$1", store).Scan(&implicitWrites); err != nil || implicitWrites != 0 {
		t.Fatalf("initial read fabricated a persisted availability row: %d, %v", implicitWrites, err)
	}
	for _, tc := range []struct {
		name, token string
		status      int
	}{
		{"owner", tokenA, 200}, {"other merchant", tokenB, 403}, {"customer", tokenCustomer, 403}, {"operator without grant", tokenOperator, 403}, {"unauthenticated", "", 401},
	} {
		status, _ := request(http.MethodGet, tc.token, nil)
		if status != tc.status {
			t.Fatalf("%s GET: got %d want %d", tc.name, status, tc.status)
		}
	}
	opID := "a02-update-" + suffix
	payload, _ := json.Marshal(map[string]any{"operationId": opID, "expectedVersion": int64(1),
		"weekly": []map[string]int{{"weekday": 1, "opens": 600, "closes": 1200}}, "preparationMinutes": 20, "reason": "Synthetic real Identity proof"})
	status, body := request(http.MethodPatch, tokenA, payload)
	if status != 200 || !bytes.Contains(body, []byte("\"version\":2")) || !bytes.Contains(body, []byte("\"replay\":false")) {
		t.Fatalf("real Identity-authorized DSH write failed: status=%d body=%s", status, body)
	}
	status, body = request(http.MethodPatch, tokenA, payload)
	if status != 200 || !bytes.Contains(body, []byte("\"replay\":true")) {
		t.Fatalf("idempotent replay did not reconcile: %d %s", status, body)
	}
	status, _ = request(http.MethodPatch, tokenB, payload)
	if status != 403 {
		t.Fatal("other Store owner bypass:", status)
	}
	if _, err = identityDB.ExecContext(ctx, "INSERT INTO "+identitySchema+".operator_permissions(actor_id,permission) VALUES($1,'operations')", operator); err != nil {
		t.Fatal(err)
	}
	status, _ = request(http.MethodGet, tokenOperator, nil)
	if status != 200 {
		t.Fatalf("current Operator grant denied: %d", status)
	}
	if _, err = identityDB.ExecContext(ctx, "UPDATE "+identitySchema+".operator_permissions SET state='REVOKED' WHERE actor_id=$1 AND permission='operations'", operator); err != nil {
		t.Fatal(err)
	}
	status, _ = request(http.MethodGet, tokenOperator, nil)
	if status != 403 {
		t.Fatalf("revoked Operator grant still allowed: %d", status)
	}
	// The current Identity Owner must require an independent platform_policies
	// permission. An operations grant cannot be treated as policy authority,
	// and a platform_policies grant must not resurrect revoked operations.
	if check := identity.RequireOperatorPermission(ctx, tokenOperator, operator, "platform_policies"); !errors.Is(check, identityaccess.ErrForbidden) {
		t.Fatalf("operations grant was accepted as platform policy authority: %v", check)
	}
	if code, _ := readCityPolicy(tokenOperator, city); code != http.StatusForbidden {
		t.Fatalf("revoked operations role was substituted for Operator policy permission: %d", code)
	}
	if _, err = identityDB.ExecContext(ctx, "INSERT INTO "+identitySchema+".operator_permissions(actor_id,permission) VALUES($1,'platform_policies')", operator); err != nil {
		t.Fatal(err)
	}
	if check := identity.RequireOperatorPermission(ctx, tokenOperator, operator, "platform_policies"); check != nil {
		t.Fatalf("current platform_policies grant was denied by real Identity: %v", check)
	}
	if code, data := readCityPolicy(tokenOperator, city); code != http.StatusOK {
		t.Fatalf("authorized city policy read denied: code=%d body=%s", code, data)
	} else {
		var actual policies.CityPolicy
		if err = json.Unmarshal(data, &actual); err != nil || actual.CityID != city || actual.Version != 1 ||
			actual.MaxPauseSeconds != 3600 || actual.MaxPreparationMinutes != 90 || actual.ChangedByActor != operator {
			t.Fatalf("DSH canonical policy readback mismatched: %+v err=%v", actual, err)
		}
	}
	for _, denied := range []struct {
		name, bearer, cityID string
		want                 int
	}{
		{"merchant", tokenA, city, http.StatusForbidden},
		{"customer", tokenCustomer, city, http.StatusForbidden},
		{"missing session", "", city, http.StatusUnauthorized},
		{"unprovisioned city", tokenOperator, "missing-city", http.StatusServiceUnavailable},
	} {
		if code, _ := readCityPolicy(denied.bearer, denied.cityID); code != denied.want {
			t.Fatalf("%s exposed unauthorized city policy: %d instead of %d", denied.name, code, denied.want)
		}
	}
	// Both current platform policy and domain authority are required for writes.
	policyOperationID := "a02-city-policy-" + suffix
	if code, _ := writeCityPolicy(tokenOperator, city, policyOperationID, 1, 2700, 60); code != http.StatusForbidden {
		t.Fatalf("single policy grant authorized write: %d", code)
	}
	if status, _ := request(http.MethodGet, tokenOperator, nil); status != http.StatusForbidden {
		t.Fatalf("platform_policies grant revived revoked operations scope: %d", status)
	}
	if _, err = identityDB.ExecContext(ctx, "UPDATE "+identitySchema+".operator_permissions SET state='ACTIVE' WHERE actor_id=$1 AND permission='operations'", operator); err != nil {
		t.Fatal(err)
	}
	for _, denied := range []struct {
		name, token string
		want        int
	}{
		{"Merchant", tokenA, http.StatusForbidden},
		{"Customer", tokenCustomer, http.StatusForbidden},
		{"no bearer", "", http.StatusUnauthorized},
	} {
		if code, _ := writeCityPolicy(denied.token, city, policyOperationID, 1, 2700, 60); code != denied.want {
			t.Fatalf("%s wrote a DSH Operator policy: %d expected %d", denied.name, code, denied.want)
		}
	}
	if code, result := writeCityPolicy(tokenOperator, city, policyOperationID, 1, 2700, 60); code != http.StatusOK || !bytes.Contains(result, []byte(`"replay":false`)) ||
		!bytes.Contains(result, []byte(`"version":2`)) {
		t.Fatalf("real Operator city policy writer denied: %d %s", code, result)
	}
	if code, result := writeCityPolicy(tokenOperator, city, policyOperationID, 1, 2700, 60); code != http.StatusOK || !bytes.Contains(result, []byte(`"replay":true`)) {
		t.Fatalf("city policy replay was not idempotent: %d %s", code, result)
	}
	if code, _ := writeCityPolicy(tokenOperator, city, policyOperationID, 1, 2701, 60); code != http.StatusConflict {
		t.Fatalf("reused city policy key accepted altered request: %d", code)
	}
	if code, _ := writeCityPolicy(tokenOperator, city, "a02-stale-policy-"+suffix, 1, 2700, 60); code != http.StatusConflict {
		t.Fatalf("stale policy version silently overwrote current DSH policy: %d", code)
	}
	if code, result := readCityPolicy(tokenOperator, city); code != http.StatusOK ||
		!bytes.Contains(result, []byte(`"version":2`)) ||
		!bytes.Contains(result, []byte(`"maxPauseSeconds":2700`)) {
		t.Fatalf("real DSH policy readback after write failed: %d %s", code, result)
	}
	// The current city limit must constrain the actual Merchant command, not
	// just the Operator policy read. Reject values once allowed by v1.
	for _, overLimit := range []map[string]any{
		{"operationId": "joined-prep-denied-" + suffix, "expectedVersion": 2, "weekly": []map[string]int{{"weekday": 1, "opens": 600, "closes": 1200}}, "preparationMinutes": 61, "reason": "Synthetic former preparation bound"},
		{"operationId": "joined-pause-denied-" + suffix, "expectedVersion": 2, "weekly": []map[string]int{{"weekday": 1, "opens": 600, "closes": 1200}}, "preparationMinutes": 20, "pausedUntil": time.Now().UTC().Add(2800 * time.Second).Format(time.RFC3339), "reason": "Synthetic former pause bound"},
	} {
		wire, e := json.Marshal(overLimit)
		if e != nil {
			t.Fatal(e)
		}
		if code, data := request(http.MethodPatch, tokenA, wire); code != http.StatusBadRequest || !bytes.Contains(data, []byte("INVALID_OPERATIONAL_CHANGE")) {
			t.Fatalf("new city limit not enforced by Merchant owner: %d %s", code, data)
		}
	}
	if _, err = identityDB.ExecContext(ctx, "INSERT INTO "+identitySchema+".operator_permissions(actor_id,permission) VALUES($1,'merchant')", operator); err != nil {
		t.Fatal(err)
	}
	assertOtherPoliciesRevoked := verifyJoinedCityPolicies(t, ctx, db, dshSchema, city, operator, tokenOperator, tokenB, tokenCustomer, identity, grants, cityPolicyServer)
	if _, err = identityDB.ExecContext(ctx, "UPDATE "+identitySchema+".operator_permissions SET state='REVOKED' WHERE actor_id=$1 AND permission='platform_policies'", operator); err != nil {
		t.Fatal(err)
	}
	if check := identity.RequireOperatorPermission(ctx, tokenOperator, operator, "platform_policies"); !errors.Is(check, identityaccess.ErrForbidden) {
		t.Fatalf("revoked platform_policies grant remained effective: %v", check)
	}
	if code, _ := readCityPolicy(tokenOperator, city); code != http.StatusForbidden {
		t.Fatalf("revoked platform_policies grant still read DSH city policy: %d", code)
	}
	if code, _ := writeCityPolicy(tokenOperator, city, "a02-policy-denied-"+suffix, 2, 2700, 60); code != http.StatusForbidden {
		t.Fatalf("revoked platform_policies grant still changed DSH city policy: %d", code)
	}
	assertOtherPoliciesRevoked()
	if _, err = identityDB.ExecContext(ctx, "UPDATE "+identitySchema+".operator_permissions SET state='REVOKED' WHERE actor_id=$1 AND permission IN ('operations','merchant')", operator); err != nil {
		t.Fatal(err)
	}
	if _, err = identityDB.ExecContext(ctx, "UPDATE "+identitySchema+".auth_sessions SET revoked_at=now() WHERE token_digest=$1", digestA); err != nil {
		t.Fatal(err)
	}
	status, _ = request(http.MethodGet, tokenA, nil)
	if status != 401 {
		t.Fatalf("revoked merchant session still allowed: %d", status)
	}
	var versions, audits, commands int
	if err = db.QueryRowContext(ctx, "SELECT version FROM "+dshSchema+".store_operational_availability WHERE store_id=$1", store).Scan(&versions); err != nil {
		t.Fatal(err)
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+".store_operational_audit WHERE store_id=$1", store).Scan(&audits); err != nil {
		t.Fatal(err)
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+".store_operational_commands WHERE store_id=$1", store).Scan(&commands); err != nil {
		t.Fatal(err)
	}
	if versions != 2 || audits != 1 || commands != 1 {
		t.Fatalf("durable Store mutation unsafe: version=%d audits=%d commands=%d", versions, audits, commands)
	}
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	independentIdentity, _ := testfixture.OpenJoinedIdentity(t)
	var independentVersion, independentAudits, revokedPermissions, revokedPolicyPermissions, revokedSessions int
	if err = independent.QueryRowContext(ctx, "SELECT version FROM "+dshSchema+".store_operational_availability WHERE store_id=$1", store).Scan(&independentVersion); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+".store_operational_audit WHERE store_id=$1", store).Scan(&independentAudits); err != nil {
		t.Fatal(err)
	}
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+identitySchema+".operator_permissions WHERE actor_id=$1 AND permission='operations' AND state='REVOKED'", operator).Scan(&revokedPermissions); err != nil {
		t.Fatal(err)
	}
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+identitySchema+".operator_permissions WHERE actor_id=$1 AND permission='platform_policies' AND state='REVOKED'", operator).Scan(&revokedPolicyPermissions); err != nil {
		t.Fatal(err)
	}
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+identitySchema+".auth_sessions WHERE token_digest=$1 AND revoked_at IS NOT NULL", digestA).Scan(&revokedSessions); err != nil {
		t.Fatal(err)
	}
	if independentVersion != 2 || independentAudits != 1 || revokedPermissions != 1 || revokedPolicyPermissions != 1 || revokedSessions != 1 {
		t.Fatalf("independent durable readback mismatch: version=%d audits=%d revokedGrants=%d revokedSessions=%d",
			independentVersion, independentAudits, revokedPermissions, revokedSessions)
	}
	var policyVersion, policyAudits, policyCommands int
	if err = independent.QueryRowContext(ctx,
		"SELECT version FROM "+dshSchema+".store_operational_limits WHERE city_id=$1", city).Scan(&policyVersion); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx,
		"SELECT count(*) FROM "+dshSchema+".store_operational_limits_audit WHERE city_id=$1", city).Scan(&policyAudits); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx,
		"SELECT count(*) FROM "+dshSchema+".store_operational_policy_commands WHERE city_id=$1", city).Scan(&policyCommands); err != nil {
		t.Fatal(err)
	}
	if policyVersion != 2 || policyAudits != 2 || policyCommands != 1 {
		t.Fatalf("real Operator policy mutation duplicated durable rows: version=%d audits=%d commands=%d",
			policyVersion, policyAudits, policyCommands)
	}
	// Use Identity's actual one-time Customer-to-Merchant issuer, not a
	// test-manufactured Merchant token. Role admission must not mint DSH
	// Store authority; only a subsequent current DSH ownership fact may do so.
	admitRequest, err := http.NewRequestWithContext(ctx, http.MethodPost, identityURL+"/v1/actors/me/merchant-role", nil)
	if err != nil {
		t.Fatal(err)
	}
	admitRequest.Header.Set("Authorization", "Bearer "+tokenCustomer)
	admitResponse, err := (&http.Client{Timeout: time.Second}).Do(admitRequest)
	if err != nil {
		t.Fatal(err)
	}
	var admission struct {
		AccessToken string `json:"accessToken"`
	}
	if admitResponse.StatusCode != http.StatusCreated {
		_ = admitResponse.Body.Close()
		t.Fatalf("real verified Customer Merchant admission denied: %d", admitResponse.StatusCode)
	}
	if err = json.NewDecoder(admitResponse.Body).Decode(&admission); err != nil {
		_ = admitResponse.Body.Close()
		t.Fatal(err)
	}
	_ = admitResponse.Body.Close()
	if len(admission.AccessToken) != 43 {
		t.Fatal("Identity merchant admission did not issue a 256-bit bearer")
	}
	if code, _ := request(http.MethodGet, admission.AccessToken, nil); code != http.StatusForbidden {
		t.Fatalf("new Merchant role implied DSH Store ownership: %d", code)
	}
	if code, _ := request(http.MethodGet, tokenCustomer, nil); code != http.StatusForbidden {
		t.Fatalf("original Customer session acquired Merchant Store authority: %d", code)
	}
	if _, err = independent.ExecContext(ctx, "UPDATE "+dshSchema+".stores SET owner_actor_id=$2 WHERE id=$1", store, customer); err != nil {
		t.Fatal(err)
	}
	if code, _ := request(http.MethodGet, admission.AccessToken, nil); code != http.StatusOK {
		t.Fatalf("current DSH ownership failed to authorize verified Merchant role: %d", code)
	}
	if code, _ := request(http.MethodGet, tokenCustomer, nil); code != http.StatusForbidden {
		t.Fatalf("Customer bearer switched to Merchant privileges after Store ownership change: %d", code)
	}
	logoutRequest, err := http.NewRequestWithContext(ctx, http.MethodDelete, identityURL+"/v1/sessions/current", nil)
	if err != nil {
		t.Fatal(err)
	}
	logoutRequest.Header.Set("Authorization", "Bearer "+admission.AccessToken)
	logoutResponse, err := (&http.Client{Timeout: time.Second}).Do(logoutRequest)
	if err != nil {
		t.Fatal(err)
	}
	_ = logoutResponse.Body.Close()
	if logoutResponse.StatusCode != http.StatusNoContent {
		t.Fatalf("Identity refused admitted Merchant bearer revocation: %d", logoutResponse.StatusCode)
	}
	if code, _ := request(http.MethodGet, admission.AccessToken, nil); code != http.StatusUnauthorized {
		t.Fatalf("revoked newly-issued Merchant bearer retained DSH Store authority: %d", code)
	}

	// Re-entry creates independent Merchant sessions, not a role-wide rotation.
	// Previously revoked credentials stay revoked; ordinary logout affects
	// only the presented session. DSH still verifies role and Store ownership.
	reenterMerchant := func() string {
		t.Helper()
		reentry, e := http.NewRequestWithContext(ctx, http.MethodPost, identityURL+"/v1/actors/me/merchant-session", nil)
		if e != nil {
			t.Fatal(e)
		}
		reentry.Header.Set("Authorization", "Bearer "+tokenCustomer)
		response, e := (&http.Client{Timeout: time.Second}).Do(reentry)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			t.Fatalf("verified Customer Merchant re-entry denied: %d", response.StatusCode)
		}
		var next struct {
			AccessToken string `json:"accessToken"`
		}
		if e = json.NewDecoder(response.Body).Decode(&next); e != nil || len(next.AccessToken) != 43 {
			t.Fatalf("Merchant re-entry returned invalid bearer: %v", e)
		}
		return next.AccessToken
	}
	firstReentry, secondReentry := reenterMerchant(), reenterMerchant()
	if firstReentry == admission.AccessToken || secondReentry == admission.AccessToken || firstReentry == secondReentry {
		t.Fatal("Identity reused a Merchant credential")
	}
	assertAccess := func(token string, want int) {
		t.Helper()
		if code, _ := request(http.MethodGet, token, nil); code != want {
			t.Fatalf("independent session Store authorization: %d want %d", code, want)
		}
	}
	assertAccess(admission.AccessToken, http.StatusUnauthorized)
	assertAccess(firstReentry, http.StatusOK)
	assertAccess(secondReentry, http.StatusOK)
	assertAccess(tokenCustomer, http.StatusForbidden)
	assertAccess(tokenB, http.StatusForbidden)
	assertPersistedSession := func(token string, revoked bool) {
		t.Helper()
		secret, e := base64.RawURLEncoding.DecodeString(token)
		if e != nil || len(secret) != 32 {
			t.Fatal("invalid synthetic session credential")
		}
		digest := sha256.Sum256(secret)
		var actor, role string
		var isRevoked bool
		if e = independentIdentity.QueryRowContext(ctx, "SELECT actor_id,role,revoked_at IS NOT NULL FROM "+identitySchema+".auth_sessions WHERE token_digest=$1", digest[:]).Scan(&actor, &role, &isRevoked); e != nil || actor != customer || role != "merchant" || isRevoked != revoked {
			t.Fatalf("durable independent session mismatch: role=%q revoked=%t error=%v", role, isRevoked, e)
		}
	}
	assertPersistedSession(admission.AccessToken, true)
	assertPersistedSession(firstReentry, false)
	assertPersistedSession(secondReentry, false)
	scopedLogout, err := http.NewRequestWithContext(ctx, http.MethodDelete, identityURL+"/v1/sessions/current", nil)
	if err != nil {
		t.Fatal(err)
	}
	scopedLogout.Header.Set("Authorization", "Bearer "+firstReentry)
	scopedResponse, err := (&http.Client{Timeout: time.Second}).Do(scopedLogout)
	if err != nil {
		t.Fatal(err)
	}
	_ = scopedResponse.Body.Close()
	if scopedResponse.StatusCode != http.StatusNoContent {
		t.Fatalf("scoped Merchant logout denied: %d", scopedResponse.StatusCode)
	}
	assertAccess(firstReentry, http.StatusUnauthorized)
	assertAccess(secondReentry, http.StatusOK)
	assertAccess(admission.AccessToken, http.StatusUnauthorized)
	assertAccess(tokenCustomer, http.StatusForbidden)
	assertAccess(tokenB, http.StatusForbidden)
	assertPersistedSession(firstReentry, true)
	assertPersistedSession(secondReentry, false)

	var currentOwner, issuedRole string
	if err = independent.QueryRowContext(ctx, "SELECT owner_actor_id FROM "+dshSchema+".stores WHERE id=$1", store).Scan(&currentOwner); err != nil {
		t.Fatal(err)
	}
	if err = independentIdentity.QueryRowContext(ctx, "SELECT role FROM "+identitySchema+".actor_roles WHERE actor_id=$1 AND role='merchant'", customer).Scan(&issuedRole); err != nil {
		t.Fatal(err)
	}
	if currentOwner != customer || issuedRole != "merchant" {
		t.Fatalf("cross-owner persisted grants are not independent: Store owner=%q role=%q", currentOwner, issuedRole)
	}
	t.Log(fmt.Sprintf("REAL_IDENTITY_DSH_POSTGRES_ISOLATED_PASS store_version=%d audits=%d commands=%d revokedGrants=%d revokedSessions=%d merchantAdmission=ONE_TIME_NO_IMPLICIT_STORE_GRANT identity_schema=%s",
		independentVersion, independentAudits, commands, revokedPermissions, revokedSessions, identitySchema))
}

func verifyFinancialStanding(t *testing.T, ctx context.Context, db, identityDB *sql.DB, identity identityaccess.Sessions, grants *PostgresRepository, identitySchema, dshSchema, operator, merchantA, merchantB, tokenOperator, tokenMerchant, store string) {
	t.Helper()
	mux := http.NewServeMux()
	mux.Handle("/v1/operators/stores/{storeID}/financial-standing", NewOperatorFinancialStandingHandler(identity, grants))
	server := httptest.NewServer(mux)
	defer server.Close()
	read := func(token, id string, want int) FinancialStanding {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/v1/operators/stores/"+id+"/financial-standing", nil)
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != want || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("financial standing got %d want %d", resp.StatusCode, want)
		}
		var result FinancialStanding
		if want == 200 {
			if err = json.NewDecoder(resp.Body).Decode(&result); err != nil {
				t.Fatal(err)
			}
		}
		return result
	}
	exec := func(target *sql.DB, query string, args ...any) {
		t.Helper()
		if _, err := target.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	read("", store, 401)
	read(tokenMerchant, store, 403)
	read(tokenOperator, store, 403)
	exec(identityDB, "INSERT INTO "+identitySchema+".operator_permissions(actor_id,permission) VALUES($1,'finance')", operator)
	assert := func(owner string) {
		t.Helper()
		got := read(tokenOperator, store, 200)
		if got != (FinancialStanding{ActorID: operator, StoreID: store, Relation: "MARKETPLACE", OwnerActorID: owner}) {
			t.Fatalf("incorrect owner standing %+v", got)
		}
	}
	assert(merchantA)
	read(tokenOperator, "absent-finance-store", 404)
	exec(db, "UPDATE "+dshSchema+".stores SET published=true,owner_actor_id=$1 WHERE id=$2", merchantB, store)
	assert(merchantB)
	exec(db, "UPDATE "+dshSchema+".stores SET published=false,owner_actor_id=$1 WHERE id=$2", merchantA, store)
	exec(identityDB, "UPDATE "+identitySchema+".operator_permissions SET state='REVOKED' WHERE actor_id=$1 AND permission='finance'", operator)
	read(tokenOperator, store, 403)
	read(tokenOperator, "absent-finance-store", 403)
	t.Log("DSH_FINANCIAL_STANDING_PASS real_identity=true real_postgres=true unpublished=true published=true owner_transfer=true permission_revocation=true")
}

func verifyVerticalLifecycle(t *testing.T, ctx context.Context, db, identityDB *sql.DB, identity identityaccess.Sessions, identitySchema, dshSchema, operator, tokenOperator, tokenMerchant, tokenCustomer string) {
	t.Helper()
	// Independent wire assertions for the joined Identity and DSH route.
	type catalogVertical struct {
		ID      string `json:"id"`
		Active  bool   `json:"active"`
		Version int64  `json:"version"`
	}
	type catalogVerticalReceipt struct {
		ActorID  string          `json:"actorId"`
		Vertical catalogVertical `json:"vertical"`
		Replay   bool            `json:"replay"`
	}
	type catalogVerticalPage struct {
		ActorID string            `json:"actorId"`
		Items   []catalogVertical `json:"items"`
	}
	type sharedCatalogDraftReceipt struct {
		ActorID     string `json:"actorId"`
		VerticalID  string `json:"verticalId"`
		OperationID string `json:"operationId"`
		ProductID   string `json:"productId"`
		VariantID   string `json:"variantId"`
		Name        string `json:"name"`
		Replay      bool   `json:"replay"`
	}
	type sharedCatalogProduct struct {
		ID     string `json:"id"`
		Name   string `json:"name"`
		Active bool   `json:"active"`
	}
	type sharedCatalogProductPage struct {
		ActorID    string                 `json:"actorId"`
		VerticalID string                 `json:"verticalId"`
		Items      []sharedCatalogProduct `json:"items"`
	}
	verticalCommand := func(op string, version int64, active bool) string {
		return fmt.Sprintf(`{"operationId":%q,"expectedVersion":%d,"active":%t,"reason":"Registry review"}`, op, version, active)
	}
	routes := http.NewServeMux()
	catalogOwner, err := catalog.New(identity, db, dshSchema)
	if err != nil {
		t.Fatal(err)
	}
	verticals := catalog.NewOperatorCatalogVerticalsHandler(catalogOwner)
	routes.Handle("GET /v1/operators/verticals", verticals)
	routes.Handle("PUT /v1/operators/verticals/{verticalID}", verticals)
	shared := catalog.NewOperatorSharedCatalogHandler(catalogOwner)
	routes.Handle("GET /v1/operators/verticals/{verticalID}/shared-products", shared)
	routes.Handle("POST /v1/operators/verticals/{verticalID}/shared-products", shared)
	server := httptest.NewServer(routes)
	defer server.Close()
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := identityDB.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	request := func(method, path, token, body string, want int) []byte {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, server.URL+path, bytes.NewBufferString(body))
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		if err != nil || resp.StatusCode != want || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("catalog registry %s %s got %d want %d body=%s err=%v", method, path, resp.StatusCode, want, data, err)
		}
		return data
	}
	path := "/v1/operators/verticals"
	id := "joined-catalog"
	item := path + "/" + id
	sharedPath := item + "/shared-products"
	const draft = `{"operationId":"joined-shared-create","name":"منتج مشترك تجريبي","reason":"إثبات المالك"}`
	const secondDraft = `{"operationId":"joined-shared-new","name":"مسودة أخرى","reason":"إثبات الرفض"}`
	create := verticalCommand("joined-vertical-create", 0, true)
	disable := verticalCommand("joined-vertical-disable", 1, false)
	var before int64
	if err := db.QueryRowContext(ctx, "SELECT revision FROM "+dshSchema+".public_revision WHERE singleton").Scan(&before); err != nil {
		t.Fatal(err)
	}
	request(http.MethodGet, path, "", "", 401)
	for _, token := range []string{tokenMerchant, tokenCustomer, tokenOperator} {
		request(http.MethodGet, path, token, "", 403)
		request(http.MethodPut, item, token, create, 403)
		request(http.MethodGet, sharedPath, token, "", 403)
		request(http.MethodPost, sharedPath, token, draft, 403)
	}
	exec("INSERT INTO "+identitySchema+".operator_permissions(actor_id,permission) VALUES($1,'catalog')", operator)
	request(http.MethodGet, path, tokenOperator, "", 200)
	receipt := func(command string, version int64, active, replay bool) {
		t.Helper()
		var got catalogVerticalReceipt
		data := request(http.MethodPut, item, tokenOperator, command, 200)
		if err := json.Unmarshal(data, &got); err != nil || got.ActorID != operator || got.Vertical != (catalogVertical{ID: id, Active: active, Version: version}) || got.Replay != replay {
			t.Fatalf("vertical receipt mismatch: %s err=%v", data, err)
		}
	}
	receipt(create, 1, true, false)
	var sharedDraft sharedCatalogDraftReceipt
	if err := json.Unmarshal(request(http.MethodPost, sharedPath, tokenOperator, draft, 200), &sharedDraft); err != nil ||
		sharedDraft.ActorID != operator || sharedDraft.VerticalID != id || sharedDraft.OperationID != "joined-shared-create" ||
		sharedDraft.ProductID == "" || sharedDraft.VariantID == "" || sharedDraft.Replay {
		t.Fatalf("shared draft receipt: %+v %v", sharedDraft, err)
	}
	var sharedPage sharedCatalogProductPage
	if err := json.Unmarshal(request(http.MethodGet, sharedPath, tokenOperator, "", 200), &sharedPage); err != nil ||
		sharedPage.ActorID != operator || sharedPage.VerticalID != id || len(sharedPage.Items) != 1 ||
		sharedPage.Items[0] != (sharedCatalogProduct{ID: sharedDraft.ProductID, Name: sharedDraft.Name, Active: false}) {
		t.Fatalf("current Operator did not read the durable inactive Product: %+v %v", sharedPage, err)
	}
	receipt(disable, 2, false, false)
	request(http.MethodPost, sharedPath, tokenOperator, secondDraft, 409)
	var replayed sharedCatalogDraftReceipt
	sharedDraft.Replay = true
	if err := json.Unmarshal(request(http.MethodPost, sharedPath, tokenOperator, draft, 200), &replayed); err != nil || replayed != sharedDraft {
		t.Fatalf("disabled vertical changed replay: %+v %v", replayed, err)
	}
	receipt(create, 1, true, true)
	request(http.MethodPut, item, tokenOperator, verticalCommand("joined-vertical-stale", 1, true), 409)
	var page catalogVerticalPage
	if err := json.Unmarshal(request(http.MethodGet, path, tokenOperator, "", 200), &page); err != nil || page.ActorID != operator {
		t.Fatalf("registry page actor mismatch: %+v err=%v", page, err)
	}
	found := false
	for _, v := range page.Items {
		found = found || v == (catalogVertical{ID: id, Active: false, Version: 2})
	}
	if !found {
		t.Fatal("disabled vertical missing from private registry")
	}
	exec("UPDATE "+identitySchema+".operator_permissions SET state='REVOKED' WHERE actor_id=$1 AND permission='catalog'", operator)
	request(http.MethodGet, path, tokenOperator, "", 403)
	request(http.MethodPut, item, tokenOperator, create, 403)
	request(http.MethodPut, item, tokenOperator, verticalCommand("joined-vertical-denied", 2, true), 403)
	request(http.MethodGet, sharedPath, tokenOperator, "", 403)
	request(http.MethodPost, sharedPath, tokenOperator, draft, 403)
	request(http.MethodPost, sharedPath, tokenOperator, secondDraft, 403)
	var version, revision, receipts int64
	var active bool
	if err := db.QueryRowContext(ctx, "SELECT version,active FROM "+dshSchema+".verticals WHERE id=$1", id).Scan(&version, &active); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRowContext(ctx, "SELECT revision FROM "+dshSchema+".public_revision WHERE singleton").Scan(&revision); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+".catalog_vertical_commands WHERE vertical_id=$1 AND actor_id=$2", id, operator).Scan(&receipts); err != nil {
		t.Fatal(err)
	}
	if version != 2 || active || revision != before+2 || receipts != 2 {
		t.Fatalf("vertical durable readback version=%d active=%t revision=%d receipts=%d", version, active, revision, receipts)
	}
	var sharedReceipts, sharedProducts, defaultVariants, linkedOffers int
	if err := db.QueryRowContext(ctx, `SELECT
		(SELECT count(*) FROM `+dshSchema+`.catalog_shared_product_commands WHERE vertical_id=$1 AND actor_id=$2),
		(SELECT count(*) FROM `+dshSchema+`.products WHERE shared_vertical_id=$1 AND id=$3 AND scope='SHARED' AND NOT active),
		(SELECT count(*) FROM `+dshSchema+`.variants WHERE product_id=$3 AND id=$4 AND NOT sellable AND NOT required_attributes_valid),
		(SELECT count(*) FROM `+dshSchema+`.offers WHERE product_id=$3)`, id, operator, sharedDraft.ProductID, sharedDraft.VariantID).
		Scan(&sharedReceipts, &sharedProducts, &defaultVariants, &linkedOffers); err != nil ||
		sharedReceipts != 1 || sharedProducts != 1 || defaultVariants != 1 || linkedOffers != 0 {
		t.Fatalf("shared draft durable readback receipts=%d products=%d variants=%d offers=%d err=%v",
			sharedReceipts, sharedProducts, defaultVariants, linkedOffers, err)
	}
	t.Log("DSH_SHARED_CATALOG_AUTHORITY_PASS real_identity=true real_postgres=true inactive_product=yes replay=yes revoked_read_and_write_denied=yes")
	t.Log("DSH_VERTICAL_LIFECYCLE_PASS real_identity=true real_postgres=true exact_replay=true permission_revocation=true")
}

// Exercise the same policy grant across every admitted policy family, and
// observe the resulting Store admission through the original Merchant owner.
// The caller revokes the grant using the existing isolated Identity fixture;
// the returned assertion checks the still-running owner routes after revocation.
func verifyJoinedCityPolicies(t *testing.T, ctx context.Context, db *sql.DB, schema, city, operator, operatorToken, merchantToken, customerToken string, identity identityaccess.Sessions, grants *PostgresRepository, cityServer *httptest.Server) func() {
	t.Helper()
	registrar, err := NewLifecycle(identity, grants)
	if err != nil {
		t.Fatal(err)
	}
	policySource, err := policies.NewPostgresPolicySource(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	operatorHandler, err := policies.MountStoreRegistrationPolicyRoutes(http.NewServeMux(), identity, policySource)
	if err != nil {
		t.Fatal(err)
	}
	routes := http.NewServeMux()
	routes.Handle("/v1/operators/", operatorHandler)
	routes.Handle("/", NewMerchantRegistrationHandler(registrar))
	registration := httptest.NewServer(routes)
	t.Cleanup(registration.Close)
	call := func(server *httptest.Server, method, path, token string, payload any, want int) []byte {
		t.Helper()
		var body io.Reader
		if payload != nil {
			wire, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			body = bytes.NewReader(wire)
		}
		req, err := http.NewRequestWithContext(ctx, method, server.URL+path, body)
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		data, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != want || res.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s got %d want %d: %s (%v)", method, path, res.StatusCode, want, data, err)
		}
		return data
	}
	base := "/v1/operators/cities/" + city
	delivery := base + "/delivery-policy"
	preview := map[string]any{"expectedVersion": 0, "radiusMetres": 10000, "distanceMetres": 2001, "distanceBands": []map[string]any{{"upToMeters": 2000, "ratePerKmMinor": 300}, {"upToMeters": nil, "ratePerKmMinor": 200}}}
	deliveryCommand := map[string]any{"operationId": "joined-delivery-001", "expectedVersion": 0, "radiusMetres": 10000, "distanceBands": preview["distanceBands"], "reason": "Reviewed isolated tariff"}
	type endpoint struct {
		server  *httptest.Server
		path    string
		command any
	}
	endpoints := []endpoint{{cityServer, delivery, deliveryCommand}}
	for _, relation := range []string{"DIRECT", "MARKETPLACE"} {
		fulfillment := base + "/fulfillment-policy/" + relation
		modeCommand := map[string]any{"operationId": "joined-modes-" + relation, "expectedVersion": 0, "allowedModes": []string{"BTHWANI_CAPTAIN", "PARTNER_CAPTAIN", "CUSTOMER_PICKUP"}, "reason": "Reviewed isolated modes"}
		admission := base + "/store-registration-policy/" + relation
		change := policies.StoreRegistrationPolicyChange{OperationID: "joined-admission-" + relation, Enabled: true, TermsVersion: "joined-terms-v1", TermsText: "Synthetic registration terms", Reason: "Reviewed isolated admission"}
		endpoints = append(endpoints, endpoint{cityServer, fulfillment, modeCommand}, endpoint{registration, admission, change})
	}
	assertDenied := func(token string, want int) {
		t.Helper()
		for _, route := range endpoints {
			call(route.server, "GET", route.path, token, nil, want)
			call(route.server, "PATCH", route.path, token, route.command, want)
		}
		for _, relation := range []string{"DIRECT", "MARKETPLACE"} {
			call(registration, "GET", base+"/store-registration-policy/"+relation+"/history", token, nil, want)
		}
		call(cityServer, "POST", delivery+"/preview", token, preview, want)
	}
	assertDenied("", 401)
	assertDenied(merchantToken, 403)
	assertDenied(customerToken, 403)

	var absence map[string]any
	if err := json.Unmarshal(call(cityServer, "GET", delivery, operatorToken, nil, 200), &absence); err != nil || len(absence) != 2 || absence["cityId"] != city || absence["version"] != float64(0) {
		t.Fatalf("delivery absence %v %v", absence, err)
	}
	var estimate struct {
		CityID  string `json:"cityId"`
		Version int64  `json:"version"`
		Fee     string `json:"feeYer"`
		Payable *bool  `json:"payable"`
	}
	if err := json.Unmarshal(call(cityServer, "POST", delivery+"/preview", operatorToken, preview, 200), &estimate); err != nil || estimate.CityID != city || estimate.Version != 0 || estimate.Fee != "601" || estimate.Payable == nil || *estimate.Payable {
		t.Fatalf("nonpayable preview %v %v", estimate, err)
	}
	var deliveryReceipt struct {
		Policy policies.CityDeliveryPolicy `json:"policy"`
		Replay bool                        `json:"replay"`
	}
	if err := json.Unmarshal(call(cityServer, "PATCH", delivery, operatorToken, deliveryCommand, 200), &deliveryReceipt); err != nil || deliveryReceipt.Replay || deliveryReceipt.Policy.Version != 1 || deliveryReceipt.Policy.RadiusMetres != 10000 || deliveryReceipt.Policy.CityID != city || len(deliveryReceipt.Policy.DistanceBands) != 2 {
		t.Fatalf("delivery write %v %v", deliveryReceipt, err)
	}
	var deliveryRead policies.CityDeliveryPolicy
	if err := json.Unmarshal(call(cityServer, "GET", delivery, operatorToken, nil, 200), &deliveryRead); err != nil || !reflect.DeepEqual(deliveryRead, deliveryReceipt.Policy) || !deliveryRead.UpdatedAt.Equal(deliveryReceipt.Policy.UpdatedAt) {
		t.Fatalf("delivery readback %v %v", deliveryRead, err)
	}
	call(cityServer, "POST", delivery+"/preview", operatorToken, preview, 409)
	for _, relation := range []string{"DIRECT", "MARKETPLACE"} {
		fulfillment := base + "/fulfillment-policy/" + relation
		var current policies.CityFulfillmentPolicy
		if err := json.Unmarshal(call(cityServer, "GET", fulfillment, operatorToken, nil, 200), &current); err != nil || current.CityID != city || current.Relation != relation || current.Version != 0 || current.AllowedModes == nil || len(current.AllowedModes) != 0 {
			t.Fatalf("fulfillment absence %v %v", current, err)
		}
		var modeCommand any
		var admissionCommand policies.StoreRegistrationPolicyChange
		admission := base + "/store-registration-policy/" + relation
		for _, route := range endpoints {
			if route.path == fulfillment {
				modeCommand = route.command
			}
			if route.path == admission {
				admissionCommand = route.command.(policies.StoreRegistrationPolicyChange)
			}
		}
		var modeReceipt struct {
			Policy policies.CityFulfillmentPolicy `json:"policy"`
			Replay bool                           `json:"replay"`
		}
		if err := json.Unmarshal(call(cityServer, "PATCH", fulfillment, operatorToken, modeCommand, 200), &modeReceipt); err != nil || modeReceipt.Replay || modeReceipt.Policy.Version != 1 || modeReceipt.Policy.CityID != city || modeReceipt.Policy.Relation != relation || modeReceipt.Policy.ChangedByActor != operator || len(modeReceipt.Policy.AllowedModes) != 3 {
			t.Fatalf("mode receipt %v %v", modeReceipt, err)
		}
		if err := json.Unmarshal(call(cityServer, "GET", fulfillment, operatorToken, nil, 200), &current); err != nil || current.Version != 1 || !reflect.DeepEqual(current, modeReceipt.Policy) || !current.UpdatedAt.Equal(*modeReceipt.Policy.UpdatedAt) {
			t.Fatalf("mode readback %v %v", current, err)
		}
		options := func(want int64) {
			t.Helper()
			var got MerchantRegistrationOptions
			if err := json.Unmarshal(call(registration, "GET", "/v1/stores/registration-options", merchantToken, nil, 200), &got); err != nil {
				t.Fatal(err)
			}
			var matches int
			for _, choice := range got.Choices {
				if choice.CityID == city && choice.Relation == relation {
					matches++
					if want == 0 || choice.PolicyVersion != want || choice.TermsVersion != admissionCommand.TermsVersion || choice.TermsText != admissionCommand.TermsText {
						t.Fatalf("incorrect Merchant admission %v", choice)
					}
				}
			}
			if (want == 0 && matches != 0) || (want > 0 && matches != 1) {
				t.Fatalf("Merchant options count %d version %d", matches, want)
			}
		}
		options(0)
		input := merchantRegisterFixture()
		input.CityID, input.Relation, input.OperationID, input.TermsVersion = city, relation, "joined-register-"+relation, admissionCommand.TermsVersion
		if data := call(registration, "POST", "/v1/stores", merchantToken, input, 403); !bytes.Contains(data, []byte("STORE_REGISTRATION_CLOSED")) {
			t.Fatalf("unconfigured policy rejection: %s", data)
		}
		var receipt policies.StoreRegistrationPolicyResult
		if err := json.Unmarshal(call(registration, "PATCH", admission, operatorToken, admissionCommand, 200), &receipt); err != nil || receipt.Replay || receipt.Policy.CityID != city || receipt.Policy.Relation != relation || receipt.Policy.Version != 1 || !receipt.Policy.Enabled || receipt.Policy.ChangedByActor != operator {
			t.Fatalf("admission receipt %v %v", receipt, err)
		}
		options(1)
		var registered MerchantRegistrationResult
		if err := json.Unmarshal(call(registration, "POST", "/v1/stores", merchantToken, input, 201), &registered); err != nil || registered.Replay || registered.Store.ID == "" || registered.Store.Published || registered.Store.Relation != relation {
			t.Fatalf("Merchant registration %v %v", registered, err)
		}
		disabled := admissionCommand
		disabled.OperationID, disabled.ExpectedVersion, disabled.Enabled, disabled.Reason = "joined-closed-"+relation, 1, false, "Reviewed closure"
		if err := json.Unmarshal(call(registration, "PATCH", admission, operatorToken, disabled, 200), &receipt); err != nil || receipt.Policy.Version != 2 || receipt.Policy.Enabled {
			t.Fatalf("closure receipt %v %v", receipt, err)
		}
		options(0)
		newInput := input
		newInput.OperationID = "joined-denied-" + relation
		if data := call(registration, "POST", "/v1/stores", merchantToken, newInput, 403); !bytes.Contains(data, []byte("STORE_REGISTRATION_CLOSED")) {
			t.Fatalf("closed policy rejection: %s", data)
		}
		var replay MerchantRegistrationResult
		if err := json.Unmarshal(call(registration, "POST", "/v1/stores", merchantToken, input, 200), &replay); err != nil || !replay.Replay || replay.Store.ID != registered.Store.ID {
			t.Fatalf("closed admission lost original receipt %v %v", replay, err)
		}
		reopened := admissionCommand
		reopened.OperationID, reopened.ExpectedVersion = "joined-reopened-"+relation, 2
		if err := json.Unmarshal(call(registration, "PATCH", admission, operatorToken, reopened, 200), &receipt); err != nil || receipt.Policy.Version != 3 || !receipt.Policy.Enabled {
			t.Fatalf("reopening receipt %v %v", receipt, err)
		}
		options(3)
		if data := call(registration, "POST", "/v1/stores", merchantToken, newInput, 409); !bytes.Contains(data, []byte("STORE_REGISTRATION_POLICY_CHANGED")) {
			t.Fatalf("stale registration consent rejection: %s", data)
		}
		var history policies.StoreRegistrationPolicyHistoryPage
		if err := json.Unmarshal(call(registration, "GET", admission+"/history?limit=2", operatorToken, nil, 200), &history); err != nil || history.CityID != city || history.Relation != relation || history.NextBeforeVersion != "2" || len(history.Entries) != 2 || history.Entries[0].Version != 3 || !history.Entries[0].Enabled || history.Entries[1].Version != 2 || history.Entries[1].Enabled {
			t.Fatalf("scoped history %v %v", history, err)
		}
		var older policies.StoreRegistrationPolicyHistoryPage
		if err := json.Unmarshal(call(registration, "GET", admission+"/history?limit=2&beforeVersion=2", operatorToken, nil, 200), &older); err != nil || older.CityID != city || older.Relation != relation || len(older.Entries) != 1 || older.Entries[0].Version != 1 || older.NextBeforeVersion != "" {
			t.Fatalf("older scoped history %v %v", older, err)
		}
		var durable int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".stores WHERE id=$1 AND city_id=$2 AND relation=$3 AND NOT published", registered.Store.ID, city, relation).Scan(&durable); err != nil || durable != 1 {
			t.Fatalf("registration changed existing Store or failed persistence %d %v", durable, err)
		}
	}
	assertDurable := func() {
		t.Helper()
		var deliveryRows, modeRows, admissionRows, storeRows int
		if err := db.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM "+schema+".service_city_delivery_policy_commands WHERE city_id=$1), (SELECT count(*) FROM "+schema+".city_fulfillment_policy_versions WHERE city_id=$1), (SELECT count(*) FROM "+schema+".store_registration_policy_commands WHERE city_id=$1), (SELECT count(*) FROM "+schema+".stores WHERE city_id=$1)", city).Scan(&deliveryRows, &modeRows, &admissionRows, &storeRows); err != nil || deliveryRows != 1 || modeRows != 2 || admissionRows != 6 || storeRows != 3 {
			t.Fatalf("durable policy/Store counts %d %d %d %d %v", deliveryRows, modeRows, admissionRows, storeRows, err)
		}
	}
	assertDurable()
	return func() {
		t.Helper()
		assertDenied(operatorToken, 403)
		assertDurable()
		t.Log("DSH_JOINED_CITY_POLICIES_PASS real_identity=true real_postgres=true delivery_preview=true fulfillment_relations=true registration_effect=true scoped_history=true revoked_all_routes=true")
	}
}
