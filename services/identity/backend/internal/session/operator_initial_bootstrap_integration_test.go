package session

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/fxamacker/cbor/v2"
	"github.com/lib/pq"
)

func TestInitialOperatorBootstrapRealPostgresAndWebAuthn(t *testing.T) {
	if os.Getenv("BTHWANI_OPERATOR_PASSKEY_INTEGRATION") != "true" {
		t.Skip("NOT_RUN: dedicated PostgreSQL + actual WebAuthn attestation fixture opt-in")
	}
	db, ctx, schema, dsn := freshIdentityFixture(t, identityInitialRootFixture)
	db.SetMaxOpenConns(10)
	origin := localOperatorOrigin
	owner, err := NewPostgresReader(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	auth, err := NewOperatorPasskeyAuth(owner, OperatorPasskeyOriginPolicy{
		RPID: "localhost", Origins: []string{origin},
	}, true)
	if err != nil {
		t.Fatal(err)
	}
	if auth.initialRootOrigin != origin {
		t.Fatal("strict initial RP origin missing")
	}
	q := func(table string) string { return schema + "." + table }
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("actors")+
		"(id,status) VALUES('customer-fixture','ACTIVE'),('merchant-fixture','ACTIVE'); "+
		"INSERT INTO "+q("actor_roles")+"(actor_id,role,status) VALUES"+
		"('customer-fixture','customer','ACTIVE'),('merchant-fixture','merchant','ACTIVE')"); err != nil {
		t.Fatal(err)
	}
	fixtureSnapshot := "SELECT jsonb_agg(jsonb_build_array(to_jsonb(a),to_jsonb(r)) ORDER BY a.id)::text FROM " +
		q("actors") + " a JOIN " + q("actor_roles") + " r ON r.actor_id=a.id WHERE r.role IN ('customer','merchant')"
	var fixturesBefore string
	if err = db.QueryRowContext(ctx, fixtureSnapshot).Scan(&fixturesBefore); err != nil {
		t.Fatal(err)
	}
	// A preexisting (even synthetic) Operator forbids initial Root bootstrap.
	// These rows belong exclusively to this disposable per-test schema.
	_, err = db.ExecContext(ctx, "INSERT INTO "+schema+".actors(id,status) VALUES('existing-operator-fixture','ACTIVE')")
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.ExecContext(ctx, "INSERT INTO "+schema+".actor_roles(actor_id,role,status) VALUES('existing-operator-fixture','operator','ACTIVE')")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = auth.IssueInitialOperatorTicket(ctx); !errors.Is(err, ErrInitialOperatorBootstrapUnavailable) {
		t.Fatalf("preexisting Operator did not prevent first Root claim: %v", err)
	}
	_, err = db.ExecContext(ctx, "DELETE FROM "+schema+".actor_roles WHERE actor_id='existing-operator-fixture'")
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.ExecContext(ctx, "DELETE FROM "+schema+".actors WHERE id='existing-operator-fixture'")
	if err != nil {
		t.Fatal(err)
	}
	ticket, err := auth.IssueInitialOperatorTicket(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(ticket) != 43 {
		t.Fatal("no high-entropy offline ticket")
	}
	if _, err = auth.IssueInitialOperatorTicket(ctx); !errors.Is(err, ErrInitialOperatorBootstrapUnavailable) {
		t.Fatalf("unexpired ticket must not be reissued: %v", err)
	}
	invalidProof := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x33}, 32))
	if _, err = auth.BeginInitialOperatorRegistration(ctx, invalidProof); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("wrong offline proof accepted: %v", err)
	}
	enrollmentHTTP := newBrowserEnrollmentFixture(t, auth, BrowserOperatorEnrollment{Bootstrap: true})
	enrollmentHTTP.rejectMalformed(t, BrowserBootstrapOptionsPath, BrowserBootstrapFinishPath, ticket)
	enrollmentHTTP.expect(t, BrowserBootstrapOptionsPath, enrollmentDocument(t, invalidProof, "", nil), http.StatusUnauthorized, "UNAUTHORIZED")
	enrollmentHTTP.expect(t, BrowserRecoveryOptionsPath, enrollmentDocument(t, ticket, "", nil), http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	options := enrollmentHTTP.begin(t, BrowserBootstrapOptionsPath, ticket)
	if options.Options == nil || options.Options.Response.RelyingParty.ID != "localhost" ||
		options.Options.Response.AuthenticatorSelection.UserVerification != "required" ||
		options.Options.Response.AuthenticatorSelection.ResidentKey != "required" {
		t.Fatal("WebAuthn must request resident user-verified credential")
	}
	credID, err := operatorPasskeyRandom32()
	if err != nil {
		t.Fatal(err)
	}
	privateKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	left, right := make([]byte, 32), make([]byte, 32)
	privateKey.PublicKey.X.FillBytes(left)
	privateKey.PublicKey.Y.FillBytes(right)
	cose, err := cbor.Marshal(map[int]any{1: 2, 3: -7, -1: 1, -2: left, -3: right})
	if err != nil {
		t.Fatal(err)
	}
	authData := make([]byte, 37+16+2+len(credID)+len(cose))
	rpHash := sha256.Sum256([]byte("localhost"))
	copy(authData[:32], rpHash[:])
	authData[32] = 0x45 // UP + UV + attested credential data
	binary.BigEndian.PutUint16(authData[53:55], uint16(len(credID)))
	copy(authData[55:55+len(credID)], credID)
	copy(authData[55+len(credID):], cose)
	attestation, err := cbor.Marshal(map[string]any{
		"fmt": "none", "attStmt": map[string]any{}, "authData": authData,
	})
	if err != nil {
		t.Fatal(err)
	}
	encode := base64.RawURLEncoding.EncodeToString
	buildCredential := func(origin string, challenge string) []byte {
		t.Helper()
		clientData, e := json.Marshal(map[string]any{
			"type": "webauthn.create", "challenge": challenge,
			"origin": origin, "crossOrigin": false,
		})
		if e != nil {
			t.Fatal(e)
		}
		out, e := json.Marshal(map[string]any{
			"id": encode(credID), "rawId": encode(credID), "type": "public-key",
			"response": map[string]string{
				"clientDataJSON":    encode(clientData),
				"attestationObject": encode(attestation),
			},
		})
		if e != nil {
			t.Fatal(e)
		}
		return out
	}
	// Owner sees the same WebAuthn challenge but rejects the wrong origin,
	// without creating a Root or consuming a legal human's credential.
	if err = auth.FinishInitialOperatorRegistration(ctx, ticket, options.CeremonyID,
		buildCredential("https://evil.example", options.Options.Response.Challenge.String())); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("forged WebAuthn origin accepted: %v", err)
	}
	// A challenge from another ceremony must not enroll an Operator, even
	// with a syntactically correct credential and the approved local Origin.
	foreignChallenge, err := operatorPasskeyRandom32()
	if err != nil {
		t.Fatal(err)
	}
	if err = auth.FinishInitialOperatorRegistration(ctx, ticket, options.CeremonyID,
		buildCredential(origin, base64.RawURLEncoding.EncodeToString(foreignChallenge))); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("foreign WebAuthn challenge accepted: %v", err)
	}
	// User presence is insufficient: a credible attestation lacking the UV
	// flag must not initialize a privileged account or burn the legal ticket.
	attestationWithUV := attestation
	authData[32] = 0x41 // UP + attested credential data, deliberately no UV
	attestation, err = cbor.Marshal(map[string]any{
		"fmt": "none", "attStmt": map[string]any{}, "authData": authData,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = auth.FinishInitialOperatorRegistration(ctx, ticket, options.CeremonyID,
		buildCredential(origin, options.Options.Response.Challenge.String())); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("attestation without user verification accepted: %v", err)
	}
	attestation = attestationWithUV
	authData[32] = 0x45
	// The authorized 10-minute bootstrap ticket cannot be finished past its
	// database deadline; restore only synthetic fixture timestamps afterward.
	_, err = db.ExecContext(ctx, "UPDATE "+schema+".operator_initial_bootstrap SET "+
		"created_at=clock_timestamp()-interval '9 minutes', "+
		"expires_at=clock_timestamp()-interval '1 second' "+
		"WHERE singleton=true AND consumed_at IS NULL")
	if err != nil {
		t.Fatal(err)
	}
	if err = auth.FinishInitialOperatorRegistration(ctx, ticket, options.CeremonyID,
		buildCredential(origin, options.Options.Response.Challenge.String())); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("expired one-time Root ticket accepted: %v", err)
	}
	_, err = db.ExecContext(ctx, "UPDATE "+schema+".operator_initial_bootstrap SET "+
		"created_at=clock_timestamp(), expires_at=clock_timestamp()+interval '9 minutes' "+
		"WHERE singleton=true AND consumed_at IS NULL")
	if err != nil {
		t.Fatal(err)
	}
	proof := buildCredential(origin, options.Options.Response.Challenge.String())
	// Fail the final claim update after the actor, grants, credential and
	// audit inserts. The valid ceremony must remain usable after rollback.
	const rollbackConstraint = "test_reject_claim_consumption"
	initialClaim := q("operator_initial_bootstrap")
	if _, err = db.ExecContext(ctx, "ALTER TABLE "+initialClaim+
		" ADD CONSTRAINT "+rollbackConstraint+" CHECK (consumed_at IS NULL)"); err != nil {
		t.Fatal(err)
	}
	var constraintError *pq.Error
	if err = auth.FinishInitialOperatorRegistration(ctx, ticket, options.CeremonyID, proof); !errors.As(err, &constraintError) ||
		constraintError.Constraint != rollbackConstraint {
		t.Fatalf("expected final claim update to fail: %v", err)
	}
	var partialWrites int
	var pending bool
	err = db.QueryRowContext(ctx, "SELECT "+
		"(SELECT count(*) FROM "+q("actors")+" WHERE id LIKE 'operator-root-%') + "+
		"(SELECT count(*) FROM "+q("actor_roles")+" WHERE role='operator') + "+
		"(SELECT count(*) FROM "+q("operator_permissions")+") + "+
		"(SELECT count(*) FROM "+q("operator_bootstrap")+") + "+
		"(SELECT count(*) FROM "+q("operator_passkey_users")+") + "+
		"(SELECT count(*) FROM "+q("operator_passkey_credentials")+") + "+
		"(SELECT count(*) FROM "+q("operator_passkey_audit")+"), "+
		"EXISTS (SELECT FROM "+initialClaim+" WHERE consumed_at IS NULL AND session_data IS NOT NULL)").Scan(&partialWrites, &pending)
	if err != nil || partialWrites != 0 || !pending {
		t.Fatalf("partial enrollment survived rollback: rows=%d pending=%t err=%v", partialWrites, pending, err)
	}
	if _, err = db.ExecContext(ctx, "ALTER TABLE "+initialClaim+" DROP CONSTRAINT "+rollbackConstraint); err != nil {
		t.Fatal(err)
	}

	// Competing submissions race for a single Owner marker.
	const contenders = 6
	document := enrollmentDocument(t, ticket, options.CeremonyID, proof)
	var succeeded atomic.Int32
	var failed atomic.Int32
	var wg sync.WaitGroup
	for range contenders {
		wg.Add(1)
		go func() {
			defer wg.Done()
			status, body, e := enrollmentHTTP.post(BrowserBootstrapFinishPath, document)
			if e == nil && status == http.StatusCreated && exactEnrollmentReceipt(body, "registered") {
				succeeded.Add(1)
			} else if e == nil && status == http.StatusUnauthorized && exactEnrollmentFailure(body, "UNAUTHORIZED") {
				failed.Add(1)
			} else {
				t.Errorf("unexpected concurrent enrollment receipt: status=%d err=%v", status, e)
			}
		}()
	}
	wg.Wait()
	if succeeded.Load() != 1 || failed.Load() != contenders-1 {
		t.Fatalf("concurrent registration: successful=%d rejected=%d", succeeded.Load(), failed.Load())
	}
	enrollmentHTTP.expect(t, BrowserBootstrapFinishPath, document, http.StatusUnauthorized, "UNAUTHORIZED")
	if _, err = auth.IssueInitialOperatorTicket(ctx); !errors.Is(err, ErrInitialOperatorBootstrapUnavailable) {
		t.Fatalf("second original Owner created: %v", err)
	}
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	var rootID string
	var grants, credentials, audit, completed, sessions int
	var fixturesAfter string
	if err = independent.QueryRowContext(ctx, fixtureSnapshot).Scan(&fixturesAfter); err != nil || fixturesAfter != fixturesBefore {
		t.Fatalf("first Operator bootstrap changed existing Customer/Merchant actor or role rows: %v", err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT actor_id FROM "+q("operator_bootstrap")+
		" WHERE singleton=true").Scan(&rootID); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+q("operator_permissions")+
		" WHERE actor_id=$1 AND state='ACTIVE'", rootID).Scan(&grants); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+q("operator_passkey_credentials")+
		" WHERE actor_id=$1 AND revoked_at IS NULL", rootID).Scan(&credentials); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+q("operator_passkey_audit")+
		" WHERE actor_id=$1 AND event_kind='ENROLLED'", rootID).Scan(&audit); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+q("operator_initial_bootstrap")+
		" WHERE consumed_at IS NOT NULL AND session_data IS NULL").Scan(&completed); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+q("auth_sessions")+
		" WHERE actor_id=$1", rootID).Scan(&sessions); err != nil {
		t.Fatal(err)
	}
	if grants != 7 || credentials != 1 || audit != 1 || completed != 1 || sessions != 0 {
		t.Fatalf("broken original Owner transaction scopes=%d credentials=%d audit=%d completed=%d sessions=%d",
			grants, credentials, audit, completed, sessions)
	}
	// A registered authenticator still needs a NEW user-verified login
	// assertion. Enrollment must not double as session issuance.
	login, err := auth.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	signAssertion := func(ceremony OperatorPasskeyAssertionOptions, counter uint32) []byte {
		clientData, err := json.Marshal(map[string]any{
			"type": "webauthn.get", "challenge": ceremony.Options.Response.Challenge,
			"origin": origin, "crossOrigin": false,
		})
		if err != nil {
			t.Fatal(err)
		}
		assertionData := make([]byte, 37)
		copy(assertionData[:32], rpHash[:])
		assertionData[32] = 0x05 // UP+UV
		binary.BigEndian.PutUint32(assertionData[33:], counter)
		clientHash := sha256.Sum256(clientData)
		signed := append(append([]byte{}, assertionData...), clientHash[:]...)
		normalized := sha256.Sum256(signed)
		signature, err := ecdsa.SignASN1(rand.Reader, privateKey, normalized[:])
		if err != nil {
			t.Fatal(err)
		}
		var handle []byte
		if err = independent.QueryRowContext(ctx, "SELECT user_handle FROM "+q("operator_passkey_users")+
			" WHERE actor_id=$1", rootID).Scan(&handle); err != nil {
			t.Fatal(err)
		}
		assertion, err := json.Marshal(map[string]any{
			"id": encode(credID), "rawId": encode(credID), "type": "public-key",
			"response": map[string]string{
				"clientDataJSON":    encode(clientData),
				"authenticatorData": encode(assertionData),
				"signature":         encode(signature), "userHandle": encode(handle),
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		return assertion
	}
	assertion := signAssertion(login, 1)
	issued, err := auth.Finish(ctx, login.CeremonyID, assertion)
	if err != nil {
		t.Fatalf("registration did not permit real signed login: %v", err)
	}
	principal, err := NewVerifier(owner).Verify(ctx, "Bearer "+issued.AccessToken)
	if err != nil || principal.ActorID != rootID || principal.Role != "operator" {
		t.Fatalf("signed login failed to verify original Identity Owner: %v", err)
	}
	issuedDigest, err := bearerDigest("Bearer " + issued.AccessToken)
	if err != nil {
		t.Fatal("issued bearer has invalid canonical digest")
	}
	for _, scope := range []string{"operations", "merchant", "catalog", "marketing", "finance", "hr", "platform_policies"} {
		if _, err = owner.LookupPermission(ctx, issuedDigest, scope); err != nil {
			t.Fatalf("first Owner missing canonical permission %s: %v", scope, err)
		}
	}
	if err = auth.FinishInitialOperatorRegistration(ctx, ticket, options.CeremonyID, proof); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("consumed original ticket was reusable: %v", err)
	}
	// Logout must revoke the exact real bearer in the authoritative Identity
	// database, without ever reactivating the first-Owner ticket or grants.
	if err = owner.Revoke(ctx, issuedDigest); err != nil {
		t.Fatalf("original Operator's logout failed: %v", err)
	}
	var revoked int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+q("auth_sessions")+
		" WHERE actor_id=$1 AND revoked_at IS NOT NULL", rootID).Scan(&revoked); err != nil {
		t.Fatal(err)
	}
	if revoked != 1 {
		t.Fatalf("original Operator session revocation not durable: %d", revoked)
	}
	if _, err = NewVerifier(owner).Verify(ctx, "Bearer "+issued.AccessToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("logged-out original Operator remained authenticated: %v", err)
	}
	for _, scope := range []string{"operations", "merchant", "catalog", "marketing", "finance", "hr", "platform_policies"} {
		if _, err = owner.LookupPermission(ctx, issuedDigest, scope); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("logged-out Root retained usable %s grant: %v", scope, err)
		}
	}
	if err = owner.Revoke(ctx, issuedDigest); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("revoked Operator session accepted a replay: %v", err)
	}

	// Use the actually enrolled original Owner, not an arbitrary Operator
	// fixture or a manually granted original marker, to prove positive access.
	scope, err := newBrowserSessionScope(origin, browserTestOwner, "operator")
	if err != nil {
		t.Fatal(err)
	}
	browserLogin, err := auth.begin(ctx, &scope)
	if err != nil {
		t.Fatal(err)
	}
	rotation, err := auth.finishBrowser(ctx, scope, browserLogin.CeremonyID, signAssertion(browserLogin, 2))
	if err != nil {
		t.Fatalf("original browser login: %v", err)
	}
	browserCredentials, err := scope.credentials(rotation.AccessToken, rotation.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	browserPrincipal, family, err := owner.observeBrowserSession(ctx, scope, browserCredentials)
	if err != nil || browserPrincipal.ActorID != rootID || family == "" {
		t.Fatalf("original browser family: %v", err)
	}
	expected := &SessionContext{ActorID: rootID, Role: "operator"}
	access, err := owner.readBrowserOperatorAccess(ctx, scope, browserCredentials, expected, family)
	if err != nil || !access.OriginalOperator || access.Session.ActorID != rootID || access.FamilyID != family || len(access.Grants) != 7 {
		t.Fatalf("original Owner access projection: %v", err)
	}
	for _, grant := range access.Grants {
		if _, err = owner.LookupPermission(ctx, *browserCredentials.access, grant); err != nil {
			t.Fatalf("projected grant %s not authorized: %v", grant, err)
		}
	}
	// Exercise actual browser HTTP on the canonical permission writer with
	// this enrolled original actor. Never modify the original actor's rights.
	target := "operator-browser-admin-fixture"
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("actors")+" (id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp())", target); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("actor_roles")+" (actor_id,role,status) VALUES($1,'operator','ACTIVE')", target); err != nil {
		t.Fatal(err)
	}
	browserHandler, err := NewBrowserSessionHandler(nil, nil, auth, browserTestOwner, true, BrowserOperatorEnrollment{})
	if err != nil {
		t.Fatal(err)
	}
	disabledHandler, err := NewBrowserSessionHandler(nil, nil, auth, browserTestOwner, false, BrowserOperatorEnrollment{})
	if err != nil {
		t.Fatal(err)
	}
	request := func(handler http.Handler, method, path, body, contextFamily string, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := browserTestRequest(method, path, origin, body)
		r.Header.Set("Sec-Fetch-Site", "cross-site")
		r.Header.Set("X-Session-Context", "operator:"+rootID+":"+contextFamily)
		r.AddCookie(&http.Cookie{Name: scope.cookieName(browserAccessPurpose), Value: rotation.AccessToken})
		r.AddCookie(&http.Cookie{Name: scope.cookieName(browserRefreshPurpose), Value: rotation.RefreshToken})
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("browser permission %s status=%d want=%d", method, w.Code, want)
		}
		return w
	}
	reviewPath := "/v1/browser/operators/" + target + "/permissions"
	changePath := reviewPath + "/finance"
	command := "{\"state\":\"ACTIVE\",\"expectedVersion\":0,\"operationId\":\"browser-admin-grant-01\",\"reason\":\"Synthetic original permission grant\"}"
	request(disabledHandler, "GET", reviewPath, "", family, 403)
	request(disabledHandler, "PATCH", changePath, command, family, 403)
	request(browserHandler, "GET", reviewPath, "", family, 200)
	request(browserHandler, "PATCH", changePath, command, "00000000-0000-0000-0000-000000000001", 409)
	request(browserHandler, "PATCH", "/v1/browser/operators/"+rootID+"/permissions/finance", command, family, 403)
	w := request(browserHandler, "PATCH", changePath, command, family, 200)
	replay := request(browserHandler, "PATCH", changePath, command, family, 200)
	if !bytes.Equal(w.Body.Bytes(), replay.Body.Bytes()) {
		t.Fatal("browser replay changed receipt")
	}
	w = request(browserHandler, "GET", reviewPath, "", family, 200)
	var revision OperatorPermissionReview
	if json.Unmarshal(w.Body.Bytes(), &revision) != nil || revision.TargetActorID != target || len(revision.Permissions) != 1 || revision.Permissions[0] != (OperatorPermissionRevision{"finance", "ACTIVE", 1}) {
		t.Fatal("browser readback missing")
	}
	var auditCount int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+q("operator_permission_commands")+" WHERE target_actor_id=$1 AND operation_id='browser-admin-grant-01'", target).Scan(&auditCount); err != nil || auditCount != 1 {
		t.Fatal("browser command audit not exactly once", err)
	}
	// The same operation ID cannot record another permission effect, and
	// the independently read journal must retain both distinct revisions.
	revokeCommand := "{\"state\":\"REVOKED\",\"expectedVersion\":1,\"operationId\":\"browser-admin-revoke-01\",\"reason\":\"Synthetic original permission revocation\"}"
	w = request(browserHandler, "PATCH", changePath, revokeCommand, family, 200)
	replay = request(browserHandler, "PATCH", changePath, revokeCommand, family, 200)
	if !bytes.Equal(w.Body.Bytes(), replay.Body.Bytes()) {
		t.Fatal("browser revoke replay changed receipt")
	}
	w = request(browserHandler, "GET", reviewPath, "", family, 200)
	if json.Unmarshal(w.Body.Bytes(), &revision) != nil || revision.TargetActorID != target ||
		len(revision.Permissions) != 1 || revision.Permissions[0] != (OperatorPermissionRevision{"finance", "REVOKED", 2}) {
		t.Fatal("browser revocation readback missing")
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+q("operator_permission_commands")+" WHERE target_actor_id=$1", target).Scan(&auditCount); err != nil || auditCount != 2 {
		t.Fatal("browser grant/revoke audit not exactly once", err)
	}
	if err = owner.retireBrowserSession(ctx, scope, browserCredentials, expected, family); err != nil {
		t.Fatal(err)
	}
	if _, err = owner.readBrowserOperatorAccess(ctx, scope, browserCredentials, expected, family); !errors.Is(err, ErrUnauthorized) {
		t.Fatal("retired original family retained projection", err)
	}
	request(browserHandler, "PATCH", changePath, command, family, 401)
}
