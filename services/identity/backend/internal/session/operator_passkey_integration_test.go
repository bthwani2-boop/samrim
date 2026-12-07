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
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/fxamacker/cbor/v2"
	"github.com/go-webauthn/webauthn/webauthn"
)

// This is an opt-in live cryptographic verification test, not a fake Identity
// owner or HTTP 200 smoke. It runs ONLY inside a dedicated disposable,
// network-isolated PostgreSQL with synthetic actor/credential fixtures.
func TestOperatorPasskeyRealWebAuthnSignatureSQL(t *testing.T) {
	if os.Getenv("BTHWANI_OPERATOR_PASSKEY_INTEGRATION") != "true" {
		t.Skip("NOT_RUN: explicit synthetic PostgreSQL WebAuthn integration opt-in")
	}
	db, ctx, schema, dsn := freshIdentityFixture(t, identityWebAuthnFixture)
	db.SetMaxOpenConns(10)
	owner, err := NewPostgresReader(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	rpID := "localhost"
	origin := "http://localhost:13000"
	service, err := NewOperatorPasskeyAuth(owner, OperatorPasskeyOriginPolicy{
		RPID: rpID, Origins: []string{origin},
	}, true)
	if err != nil {
		t.Fatal(err)
	}
	handler := NewOperatorPasskeyHandler(service)
	server := httptest.NewServer(handler)
	defer server.Close()
	client := &http.Client{Timeout: 5 * time.Second}

	actor := "operator-passkey-synthetic-s02"
	userHandle, err := operatorPasskeyRandom32()
	if err != nil {
		t.Fatal(err)
	}
	credentialID, err := operatorPasskeyRandom32()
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
	// COSE EC2 / ES256, using the same public-key representation the upstream
	// WebAuthn verifier expects; only a real matching ECDSA signature can pass.
	publicKey, err := cbor.Marshal(map[int]any{1: 2, 3: -7, -1: 1, -2: left, -3: right})
	if err != nil {
		t.Fatal(err)
	}
	cred := webauthn.Credential{
		ID: credentialID, PublicKey: publicKey,
		Flags:           webauthn.CredentialFlags{UserPresent: true, UserVerified: true},
		Authenticator:   webauthn.Authenticator{SignCount: 0},
		AttestationType: "none", AttestationFormat: "none",
	}
	credJSON, err := json.Marshal(cred)
	if err != nil {
		t.Fatal(err)
	}
	q := func(table string) string { return schema + "." + table }
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("actors")+
		"(id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp())", actor); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("actor_roles")+
		"(actor_id,role,status,version) VALUES($1,'operator','ACTIVE',$2)", actor, int64(math.MaxInt64)); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("operator_passkey_users")+
		"(rp_id,actor_id,user_handle) VALUES($1,$2,$3)", rpID, actor, userHandle); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("operator_passkey_credentials")+
		"(rp_id,credential_id,actor_id,credential_json) VALUES($1,$2,$3,$4)",
		rpID, credentialID, actor, string(credJSON)); err != nil {
		t.Fatal(err)
	}

	begin := func() OperatorPasskeyAssertionOptions {
		t.Helper()
		request, err := http.NewRequestWithContext(ctx, http.MethodPost,
			server.URL+OperatorPasskeyOptionsPath, http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != 200 || response.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("WebAuthn begin HTTP %d", response.StatusCode)
		}
		var options OperatorPasskeyAssertionOptions
		if err = json.NewDecoder(io.LimitReader(response.Body, 20480)).Decode(&options); err != nil {
			t.Fatal(err)
		}
		if len(options.CeremonyID) != 43 || options.Options == nil ||
			len(options.Options.Response.Challenge) < 32 || options.Options.Response.RelyingPartyID != rpID {
			t.Fatal("invalid library-generated passkey challenge/RPID")
		}
		return options
	}
	sign := func(options OperatorPasskeyAssertionOptions, originOverride string, flags byte, counter uint32, handle []byte, wrongSignature bool) []byte {
		t.Helper()
		if originOverride == "" {
			originOverride = origin
		}
		clientData, err := json.Marshal(map[string]any{
			"type": "webauthn.get", "challenge": options.Options.Response.Challenge,
			"origin": originOverride, "crossOrigin": false,
		})
		if err != nil {
			t.Fatal(err)
		}
		authData := make([]byte, 37)
		rpHash := sha256.Sum256([]byte(rpID))
		copy(authData[:32], rpHash[:])
		authData[32] = flags
		binary.BigEndian.PutUint32(authData[33:], counter)
		cdh := sha256.Sum256(clientData)
		signed := append(append([]byte{}, authData...), cdh[:]...)
		hash := sha256.Sum256(signed)
		signature, err := ecdsa.SignASN1(rand.Reader, privateKey, hash[:])
		if err != nil {
			t.Fatal(err)
		}
		if wrongSignature {
			signature[len(signature)-1] ^= 1
		}
		encoded := func(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
		assertion := map[string]any{
			"id": encoded(credentialID), "rawId": encoded(credentialID), "type": "public-key",
			"response": map[string]string{
				"clientDataJSON":    encoded(clientData),
				"authenticatorData": encoded(authData),
				"signature":         encoded(signature), "userHandle": encoded(handle),
			},
		}
		raw, err := json.Marshal(assertion)
		if err != nil {
			t.Fatal(err)
		}
		return raw
	}
	finish := func(options OperatorPasskeyAssertionOptions, assertion []byte, want int) IssuedRoleSession {
		t.Helper()
		raw, e := json.Marshal(map[string]any{
			"ceremonyId": options.CeremonyID, "credential": json.RawMessage(assertion),
		})
		if e != nil {
			t.Fatal(e)
		}
		request, e := http.NewRequestWithContext(ctx, http.MethodPost,
			server.URL+OperatorPasskeyFinishPath, bytes.NewReader(raw))
		if e != nil {
			t.Fatal(e)
		}
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-Role", "operator")
		response, e := client.Do(request)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		if response.StatusCode != want {
			t.Fatalf("WebAuthn finish HTTP=%d wanted=%d (no sensitive body logged)", response.StatusCode, want)
		}
		if response.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("auth result cacheable")
		}
		if want != 200 {
			return IssuedRoleSession{}
		}
		var issued IssuedRoleSession
		if e = json.NewDecoder(io.LimitReader(response.Body, 2048)).Decode(&issued); e != nil {
			t.Fatal(e)
		}
		if len(issued.AccessToken) != 43 || !issued.SessionExpiresAt.After(time.Now()) {
			t.Fatal("valid assertion did not yield canonical expiring Identity opaque token")
		}
		return issued
	}

	first := begin()
	valid := sign(first, "", 0x05, 1, userHandle, false)
	issued := finish(first, valid, 200)
	principal, err := NewVerifier(owner).Verify(ctx, "Bearer "+issued.AccessToken)
	if err != nil || principal.ActorID != actor || principal.Role != "operator" {
		t.Fatalf("library-authenticated session not accepted by canonical Identity owner: %v", err)
	}
	finish(first, valid, 401) // strict same-ceremony replay denied
	for _, tc := range []struct {
		name, alteredOrigin         string
		flags                       byte
		counter                     uint32
		wrongSignature, wrongHandle bool
	}{
		{"origin spoof", "https://evil.example", 0x05, 2, false, false},
		{"user verification missing", "", 0x01, 2, false, false},
		{"wrong raw ECDSA signature", "", 0x05, 2, true, false},
		{"cross actor user handle", "", 0x05, 2, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			options := begin()
			handle := userHandle
			if tc.wrongHandle {
				handle = bytes.Repeat([]byte{0x77}, 32)
			}
			finish(options, sign(options, tc.alteredOrigin, tc.flags, tc.counter, handle, tc.wrongSignature), 401)
		})
	}
	// An active bearer is not a login bypass when the original actor is
	// suspended: the owner join resolves status on each assertion.
	if _, err = db.ExecContext(ctx, "UPDATE "+q("actors")+" SET status='SUSPENDED' WHERE id=$1", actor); err != nil {
		t.Fatal(err)
	}
	suspended := begin()
	finish(suspended, sign(suspended, "", 0x05, 2, userHandle, false), 401)
	if _, err = db.ExecContext(ctx, "UPDATE "+q("actors")+" SET status='ACTIVE' WHERE id=$1", actor); err != nil {
		t.Fatal(err)
	}
	// Signature with a repeated NONZERO sign counter is clone evidence.
	// Fail closed, revoke credential and every affected Operator session.
	cloned := begin()
	finish(cloned, sign(cloned, "", 0x05, 1, userHandle, false), 401)
	if _, err = NewVerifier(owner).Verify(ctx, "Bearer "+issued.AccessToken); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("cloned credential did not revoke previous bearer: %v", err)
	}

	// Independent DB handle proves the durable owner state; the test cannot
	// claim success solely from HTTP 200 or mock signCount.
	readback, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer readback.Close()
	var epoch int64
	if err = readback.QueryRowContext(ctx, "SELECT version FROM "+q("actor_roles")+" WHERE actor_id=$1 AND role='operator'", actor).Scan(&epoch); err != nil || epoch != 1 {
		t.Fatalf("clone did not retire exhausted security epoch: %d %v", epoch, err)
	}
	var status string
	var count int64
	var clone bool
	var revoked bool
	if err = readback.QueryRowContext(ctx, "SELECT sign_count,clone_warning,revoked_at IS NOT NULL FROM "+
		q("operator_passkey_credentials")+" WHERE rp_id=$1 AND credential_id=$2", rpID, credentialID).
		Scan(&count, &clone, &revoked); err != nil || count != 1 || !clone || !revoked {
		t.Fatalf("credential replay/counter not durably refused count=%d clone=%v revoked=%v error=%v", count, clone, revoked, err)
	}
	if err = readback.QueryRowContext(ctx, "SELECT status FROM "+q("actors")+" WHERE id=$1", actor).Scan(&status); err != nil || status != "ACTIVE" {
		t.Fatalf("synthetic actor state corrupted: %v", err)
	}
	var issuedSessions, revokedSessions, failedAudits, successfulAudits, clonedAudits int
	if err = readback.QueryRowContext(ctx, "SELECT count(*),count(*) FILTER (WHERE revoked_at IS NOT NULL) FROM "+
		q("auth_sessions")+" WHERE actor_id=$1 AND role='operator'", actor).
		Scan(&issuedSessions, &revokedSessions); err != nil || issuedSessions != 1 || revokedSessions != 1 {
		t.Fatalf("canonical Identity session durability wrong issued=%d revoked=%d err=%v", issuedSessions, revokedSessions, err)
	}
	if err = readback.QueryRowContext(ctx, "SELECT count(*) FILTER (WHERE event_kind='AUTH_REJECTED'),"+
		"count(*) FILTER (WHERE event_kind='AUTHENTICATED'),"+
		"count(*) FILTER (WHERE event_kind='CREDENTIAL_REVOKED') FROM "+q("operator_passkey_audit")).
		Scan(&failedAudits, &successfulAudits, &clonedAudits); err != nil || failedAudits < 5 || successfulAudits != 1 || clonedAudits != 1 {
		t.Fatalf("real SQL audit missing failed=%d pass=%d clone=%d err=%v", failedAudits, successfulAudits, clonedAudits, err)
	}
	t.Logf("PASS real ES256 signature + UV/RPID/origin/challenge verified by upstream, one-use replay blocked, persisted counter=%d, clone revoke and audit=%d/%d/%d", count, failedAudits, successfulAudits, clonedAudits)

	// Recovery is distinct from authentication and must also retire an
	// exhausted role epoch. All identities, proof rows and keys here are
	// synthetic; the real WebAuthn library verifies the new attestation.
	credentialID, err = operatorPasskeyRandom32()
	if err != nil {
		t.Fatal(err)
	}
	cred.ID = credentialID
	credJSON, err = json.Marshal(cred)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("operator_passkey_credentials")+"(rp_id,credential_id,actor_id,credential_json) VALUES($1,$2,$3,$4)", rpID, credentialID, actor, string(credJSON)); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("operator_permissions")+"(actor_id,role,permission,state,version) VALUES($1,'operator','finance','ACTIVE',1)", actor); err != nil {
		t.Fatal(err)
	}
	oldLogin := begin()
	oldSession := finish(oldLogin, sign(oldLogin, "", 0x05, 1, userHandle, false), 200)
	oldDigest, err := bearerDigest("Bearer " + oldSession.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	oldFamily, err := owner.StartPersistent(ctx, oldDigest)
	if err != nil {
		t.Fatal(err)
	}
	oldRefresh, err := bearerDigest("Bearer " + oldFamily.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+q("actor_roles")+" SET version=$2 WHERE actor_id=$1 AND role='operator'", actor, int64(math.MaxInt64)); err != nil {
		t.Fatal(err)
	}
	maxLogin := begin()
	maxSession := finish(maxLogin, sign(maxLogin, "", 0x05, 2, userHandle, false), 200)
	maxDigest, err := bearerDigest("Bearer " + maxSession.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	maxFamily, err := owner.StartPersistent(ctx, maxDigest)
	if err != nil {
		t.Fatal(err)
	}
	maxRefresh, err := bearerDigest("Bearer " + maxFamily.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = owner.LookupPermission(ctx, maxDigest, "finance"); err != nil {
		t.Fatal(err)
	}
	proof, proofDigest, err := randomPersistentToken()
	if err != nil {
		t.Fatal(err)
	}
	competing, competingDigest, err := randomPersistentToken()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+q("operator_passkey_recovery_proofs")+"(proof_digest,actor_id,expires_at) VALUES($1,$3,clock_timestamp()+interval '9 minutes'),($2,$3,clock_timestamp()+interval '9 minutes')", proofDigest[:], competingDigest[:], actor); err != nil {
		t.Fatal(err)
	}
	enrollmentHTTP := newBrowserEnrollmentFixture(t, service, BrowserOperatorEnrollment{Recovery: true})
	enrollmentHTTP.rejectMalformed(t, BrowserRecoveryOptionsPath, BrowserRecoveryFinishPath, proof)
	enrollmentHTTP.expect(t, BrowserBootstrapOptionsPath, enrollmentDocument(t, proof, "", nil), http.StatusServiceUnavailable, "OWNER_UNAVAILABLE")
	recovery := enrollmentHTTP.begin(t, BrowserRecoveryOptionsPath, proof)
	competingRecovery := enrollmentHTTP.begin(t, BrowserRecoveryOptionsPath, competing)
	newID, err := operatorPasskeyRandom32()
	if err != nil {
		t.Fatal(err)
	}
	newKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	left, right = make([]byte, 32), make([]byte, 32)
	newKey.PublicKey.X.FillBytes(left)
	newKey.PublicKey.Y.FillBytes(right)
	newCOSE, err := cbor.Marshal(map[int]any{1: 2, 3: -7, -1: 1, -2: left, -3: right})
	if err != nil {
		t.Fatal(err)
	}
	attested := make([]byte, 37+16+2+len(newID)+len(newCOSE))
	rpHash := sha256.Sum256([]byte(rpID))
	copy(attested[:32], rpHash[:])
	attested[32] = 0x45
	binary.BigEndian.PutUint16(attested[53:55], uint16(len(newID)))
	copy(attested[55:55+len(newID)], newID)
	copy(attested[55+len(newID):], newCOSE)
	attestation, err := cbor.Marshal(map[string]any{"fmt": "none", "attStmt": map[string]any{}, "authData": attested})
	if err != nil {
		t.Fatal(err)
	}
	buildRecovery := func(options OperatorRecoveryOptions, requestOrigin string) []byte {
		t.Helper()
		clientData, e := json.Marshal(map[string]any{"type": "webauthn.create", "challenge": options.Options.Response.Challenge, "origin": requestOrigin, "crossOrigin": false})
		if e != nil {
			t.Fatal(e)
		}
		encode := base64.RawURLEncoding.EncodeToString
		payload, e := json.Marshal(map[string]any{"id": encode(newID), "rawId": encode(newID), "type": "public-key", "response": map[string]string{"clientDataJSON": encode(clientData), "attestationObject": encode(attestation)}})
		if e != nil {
			t.Fatal(e)
		}
		return payload
	}
	enrollmentHTTP.expect(t, BrowserRecoveryFinishPath, enrollmentDocument(t, proof, recovery.CeremonyID, buildRecovery(recovery, "https://evil.example")), http.StatusUnauthorized, "UNAUTHORIZED")
	if _, err = owner.LookupPermission(ctx, maxDigest, "finance"); err != nil {
		t.Fatalf("failed recovery revoked active authority: %v", err)
	}
	var sessionsBefore int
	if err = readback.QueryRowContext(ctx, "SELECT count(*) FROM "+q("auth_sessions")+" WHERE actor_id=$1", actor).Scan(&sessionsBefore); err != nil {
		t.Fatal(err)
	}
	document := enrollmentDocument(t, proof, recovery.CeremonyID, buildRecovery(recovery, origin))
	enrollmentHTTP.expect(t, BrowserRecoveryFinishPath, document, http.StatusOK, "recovered")
	enrollmentHTTP.expect(t, BrowserRecoveryFinishPath, document, http.StatusUnauthorized, "UNAUTHORIZED")
	enrollmentHTTP.expect(t, BrowserRecoveryFinishPath, enrollmentDocument(t, competing, competingRecovery.CeremonyID, buildRecovery(competingRecovery, origin)), http.StatusUnauthorized, "UNAUTHORIZED")
	if err = readback.QueryRowContext(ctx, "SELECT version FROM "+q("actor_roles")+" WHERE actor_id=$1 AND role='operator'", actor).Scan(&epoch); err != nil || epoch != 1 {
		t.Fatalf("recovery did not rotate exhausted epoch: %d %v", epoch, err)
	}
	if err = readback.QueryRowContext(ctx, "SELECT count(*),count(*) FILTER (WHERE revoked_at IS NOT NULL) FROM "+q("auth_sessions")+" WHERE actor_id=$1", actor).Scan(&issuedSessions, &revokedSessions); err != nil || issuedSessions != sessionsBefore || revokedSessions != sessionsBefore {
		t.Fatalf("recovery issued or failed to revoke credentials: sessions=%d revoked=%d before=%d err=%v", issuedSessions, revokedSessions, sessionsBefore, err)
	}
	for _, d := range [][32]byte{oldDigest, maxDigest} {
		if _, err = owner.Lookup(ctx, d); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("old access survived recovery: %v", err)
		}
	}
	for _, credential := range []struct {
		digest [32]byte
		family string
	}{{oldRefresh, oldFamily.FamilyID}, {maxRefresh, maxFamily.FamilyID}} {
		expected := &SessionContext{ActorID: actor, Role: "operator", FamilyID: credential.family}
		if _, err = owner.RotatePersistent(ctx, credential.digest, expected); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("old refresh survived recovery: %v", err)
		}
	}
	oldCredentialLogin := begin()
	finish(oldCredentialLogin, sign(oldCredentialLogin, "", 0x05, 3, userHandle, false), 401)
	credentialID, privateKey = newID, newKey
	recoveredLogin := begin()
	recoveredSession := finish(recoveredLogin, sign(recoveredLogin, "", 0x05, 1, userHandle, false), 200)
	recoveredPrincipal, err := NewVerifier(owner).VerifyPermission(ctx, "Bearer "+recoveredSession.AccessToken, "finance")
	if err != nil || recoveredPrincipal.ActorID != actor {
		t.Fatalf("recovered key failed same-actor separate authentication and permission continuity: %v", err)
	}
	var activeCredentials, consumedProofs, revokedProofs, liveFamilies, recoveryAudits int
	if err = readback.QueryRowContext(ctx, "SELECT count(*) FROM "+q("operator_passkey_credentials")+" WHERE actor_id=$1 AND revoked_at IS NULL", actor).Scan(&activeCredentials); err != nil || activeCredentials != 1 {
		t.Fatalf("active recovered credentials=%d err=%v", activeCredentials, err)
	}
	if err = readback.QueryRowContext(ctx, "SELECT count(*) FILTER (WHERE consumed_at IS NOT NULL),count(*) FILTER (WHERE revoked_at IS NOT NULL) FROM "+q("operator_passkey_recovery_proofs")+" WHERE actor_id=$1", actor).Scan(&consumedProofs, &revokedProofs); err != nil || consumedProofs != 1 || revokedProofs != 1 {
		t.Fatalf("recovery proof readback consumed=%d revoked=%d err=%v", consumedProofs, revokedProofs, err)
	}
	if err = readback.QueryRowContext(ctx, "SELECT count(*) FROM "+q("auth_session_families")+" WHERE actor_id=$1 AND revoked_at IS NULL", actor).Scan(&liveFamilies); err != nil || liveFamilies != 0 {
		t.Fatalf("old families alive=%d err=%v", liveFamilies, err)
	}
	if err = readback.QueryRowContext(ctx, "SELECT count(*) FROM "+q("operator_passkey_audit")+" WHERE actor_id=$1 AND event_kind='RECOVERED'", actor).Scan(&recoveryAudits); err != nil || recoveryAudits != 1 {
		t.Fatalf("recovery audit=%d err=%v", recoveryAudits, err)
	}
	t.Log("ROLE_EPOCH_RECOVERY: actual WebAuthn attestation, exhausted epoch retired, stale and current access/families denied, competing proof and old key rejected, separate same-actor login and grant continuity")

	t.Run("original passkey browser family and current Operator grants", func(t *testing.T) {
		handler, err := NewBrowserSessionHandler(nil, nil, service, browserTestOwner, true, BrowserOperatorEnrollment{})
		if err != nil {
			t.Fatal(err)
		}
		request := func(method, path string, body []byte, cookies []*http.Cookie, expected, operation string, want int) *httptest.ResponseRecorder {
			t.Helper()
			r := browserTestRequest(method, path, origin, string(body))
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			for _, cookie := range cookies {
				r.AddCookie(cookie)
			}
			if expected != "" {
				r.Header.Set("X-Session-Context", expected)
			}
			if operation != "" {
				r.Header.Set(ownerOperationHeader, operation)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("%s %s HTTP=%d want=%d", method, path, w.Code, want)
			}
			return w
		}
		payload := func(options OperatorPasskeyAssertionOptions, assertion []byte) []byte {
			raw, err := json.Marshal(map[string]any{"ceremonyId": options.CeremonyID, "credential": json.RawMessage(assertion)})
			if err != nil {
				t.Fatal(err)
			}
			return raw
		}
		native := begin()
		request("POST", BrowserPasskeyFinishPath, payload(native, sign(native, "", 0x05, 2, userHandle, false)), nil, "", "", 401)
		w := request("POST", BrowserPasskeyOptionsPath, nil, nil, "", "", 200)
		var options OperatorPasskeyAssertionOptions
		if json.Unmarshal(w.Body.Bytes(), &options) != nil || options.Options == nil || options.Options.Response.RelyingPartyID != rpID {
			t.Fatal("original RP changed")
		}
		assertion := sign(options, "", 0x05, 2, userHandle, false)
		finish(options, assertion, 401) // the same verified browser assertion is not a native issuance proof.
		w = request("POST", BrowserPasskeyFinishPath, payload(options, assertion), nil, "", "", 200)
		var state browserState
		if json.Unmarshal(w.Body.Bytes(), &state) != nil || state.Session == nil || state.Session.Role != "operator" || state.Session.ActorID != actor || state.FamilyID == nil || state.RenewalRequired {
			t.Fatal("browser owner family missing")
		}
		cookies := w.Result().Cookies()
		if len(cookies) != 2 {
			t.Fatal("missing browser pair")
		}
		for _, c := range cookies {
			if !c.Partitioned || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteNoneMode || bytes.Contains(w.Body.Bytes(), []byte(c.Value)) {
				t.Fatal("unsafe browser credential")
			}
			digest, err := bearerDigest("Bearer " + c.Value)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := owner.Lookup(ctx, digest); !errors.Is(err, ErrUnauthorized) {
				t.Fatal("browser secret reused as native", err)
			}
		}
		request("POST", BrowserPasskeyFinishPath, payload(options, assertion), nil, "", "", 401)
		request("POST", BrowserPasskeyOptionsPath, nil, cookies, "", "", 409)
		family := *state.FamilyID
		expected := "operator:" + actor + ":" + family
		request("GET", BrowserOperatorAccessPath, nil, nil, expected, "", 401)
		request("GET", BrowserOperatorAccessPath, nil, cookies, "", "", 400)
		request("GET", BrowserOperatorAccessPath, nil, cookies, "operator:"+actor+":00000000-0000-0000-0000-000000000001", "", 409)
		readAccess := func() browserOperatorAccess {
			t.Helper()
			w := request("GET", BrowserOperatorAccessPath, nil, cookies, expected, "", 200)
			var access browserOperatorAccess
			if json.Unmarshal(w.Body.Bytes(), &access) != nil || access.Session.ActorID != actor || access.Session.Role != "operator" || access.FamilyID != family || access.OriginalOperator || access.Grants == nil {
				t.Fatal("invalid workspace snapshot")
			}
			return access
		}
		hasFinance := func(access browserOperatorAccess) bool {
			for _, grant := range access.Grants {
				if grant == "finance" {
					return true
				}
			}
			return false
		}
		request("GET", "/v1/browser/operators/"+actor+"/permissions", nil, cookies, expected, "", 403)
		request("PATCH", "/v1/browser/operators/"+actor+"/permissions/finance", []byte("{\"state\":\"REVOKED\",\"expectedVersion\":1,\"operationId\":\"nonroot-test-01\",\"reason\":\"Synthetic forbidden self revoke\"}"), cookies, expected, "", 403)
		if access := readAccess(); len(access.Grants) != 1 || !hasFinance(access) {
			t.Fatal("current Finance grant missing")
		}
		ops := []string{"getOperatorCommercialAgreementReview", "recordIsolatedFinanceAgreementProposal", "recordIsolatedFinanceAgreementDecision", "getOperatorStoreFinancialStanding"}
		resolve := func(grant, operation string, want int) *httptest.ResponseRecorder {
			t.Helper()
			r := httptest.NewRequest("GET", OwnerGrantReadPath, nil)
			r.Header.Set("Authorization", "Bearer "+grant)
			r.Header.Set(ownerOperationHeader, operation)
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("grant %s HTTP=%d want=%d", operation, w.Code, want)
			}
			return w
		}
		issue := func(operation string) string {
			t.Helper()
			w := request("POST", BrowserOwnerGrantPath, nil, cookies, expected, operation, 200)
			var receipt struct{ Grant string }
			if json.Unmarshal(w.Body.Bytes(), &receipt) != nil || receipt.Grant == "" {
				t.Fatal("missing grant")
			}
			return receipt.Grant
		}
		issued := map[string]string{}
		delegated := []string{}
		for _, operation := range ops {
			token := issue(operation)
			issued[operation] = token
			w := resolve(token, operation, 200)
			if operation == ops[3] {
				continue
			}
			var proof struct {
				Principal
				Permission    string
				StandingGrant string
			}
			if json.Unmarshal(w.Body.Bytes(), &proof) != nil || proof.ActorID != actor || proof.Role != "operator" || proof.Permission != "finance" || proof.StandingGrant == "" || proof.StandingGrant == token {
				t.Fatal("missing current Finance authority")
			}
			resolve(proof.StandingGrant, ops[3], 200)
			resolve(proof.StandingGrant, operation, 401)
			delegated = append(delegated, proof.StandingGrant)
			for _, other := range ops {
				if other != operation {
					resolve(token, other, 401)
				}
			}
		}
		// All current non-Finance Operator grant families use one permission
		// lifecycle. A different permission, role session, or operation is not
		// a substitute for the exact current grant. The original Finance family
		// remains active throughout these independent withdrawals.
		families := []struct {
			permission string
			operations []string
		}{
			{"hr", []string{"listCompanyEmployees", "registerCompanyEmployee", "getCompanyEmployee", "changeCompanyEmployeeProfile", "listCompanyEmployeeProfileChanges", "getCompanyEmployeeRegistrationAudit"}},
			{"catalog", []string{"listOperatorCatalogVerticals", "changeOperatorCatalogVertical", "listOperatorCatalogCategories", "changeOperatorCatalogCategory", "listOperatorSharedCatalogProducts", "createOperatorSharedCatalogDraft"}},
			{"merchant", []string{"listOperatorStorePublicationReview"}},
			{"operations", []string{"listOperatorCaptainInterest", "markOperatorCaptainInterestContacted", "listOperatorCaptainStandings", "getOperatorCaptainStanding", "changeCaptainStandingByAuthorizedOperator", "getStoreOperationalAvailability", "updateStoreOperationalAvailability"}},
			{"platform_policies", []string{"getCityStoreOperationalPolicy", "listCityStoreOperationalPolicyHistory", "getCityDeliveryPolicy", "previewCityDeliveryPolicy", "getCityFulfillmentPolicy", "getOperatorStoreRegistrationPolicy", "listOperatorStoreRegistrationPolicyHistory"}},
		}
		allOperations := append([]string{}, ops...)
		for _, f := range families {
			allOperations = append(allOperations, f.operations...)
		}
		for _, f := range families {
			for _, op := range f.operations {
				request("POST", BrowserOwnerGrantPath, nil, cookies, expected, op, 403)
			}
			if _, err := db.ExecContext(ctx, "INSERT INTO "+q("operator_permissions")+"(actor_id,role,permission,state,version) VALUES($1,'operator',$2,'ACTIVE',1)", actor, f.permission); err != nil {
				t.Fatal(err)
			}
			access := readAccess()
			present := false
			for _, permission := range access.Grants {
				present = present || permission == f.permission
			}
			if len(access.Grants) != 2 || !present || !hasFinance(access) {
				t.Fatal("permission did not project independently", f.permission)
			}
			grants := map[string]string{}
			for _, op := range f.operations {
				grant := issue(op)
				grants[op] = grant
				var proof Principal
				w := resolve(grant, op, 200)
				if json.Unmarshal(w.Body.Bytes(), &proof) != nil || proof.ActorID != actor || proof.Role != "operator" || !proof.ExpiresAt.After(time.Now()) {
					t.Fatal("wrong current principal", op)
				}
				for _, other := range allOperations {
					if other != op {
						resolve(grant, other, 401)
					}
				}
				for _, financeGrant := range issued {
					resolve(financeGrant, op, 401)
				}
			}
			if _, err := db.ExecContext(ctx, "UPDATE "+q("operator_permissions")+" SET state='REVOKED' WHERE actor_id=$1 AND permission=$2", actor, f.permission); err != nil {
				t.Fatal(err)
			}
			for op, grant := range grants {
				resolve(grant, op, 403)
				request("POST", BrowserOwnerGrantPath, nil, cookies, expected, op, 403)
			}
			if access := readAccess(); len(access.Grants) != 1 || !hasFinance(access) {
				t.Fatal("withdrawn permission remained visible", f.permission)
			}
			for op, grant := range issued {
				resolve(grant, op, 200)
			}
		}
		// Composed policy grants require both independent current permissions.
		for _, domain := range []struct {
			scope      string
			operations []string
		}{
			{"operations", []string{"replaceCityStoreOperationalPolicy", "replaceCityDeliveryPolicy", "replaceCityFulfillmentPolicy", "readOrderStageTarget"}},
			{"merchant", []string{"changeOperatorStoreRegistrationPolicy"}},
		} {
			setScope := func(scope, state string) {
				t.Helper()
				if _, err := db.ExecContext(ctx, "UPDATE "+q("operator_permissions")+" SET state=$2 WHERE actor_id=$1 AND permission=$3", actor, state, scope); err != nil {
					t.Fatal(err)
				}
			}
			for _, op := range domain.operations {
				request("POST", BrowserOwnerGrantPath, nil, cookies, expected, op, 403)
			}
			setScope("platform_policies", "ACTIVE")
			for _, op := range domain.operations {
				request("POST", BrowserOwnerGrantPath, nil, cookies, expected, op, 403)
			}
			setScope("platform_policies", "REVOKED")
			setScope(domain.scope, "ACTIVE")
			for _, op := range domain.operations {
				request("POST", BrowserOwnerGrantPath, nil, cookies, expected, op, 403)
			}
			setScope("platform_policies", "ACTIVE")
			grants := map[string]string{}
			for _, op := range domain.operations {
				grants[op] = issue(op)
				resolve(grants[op], op, 200)
			}
			setScope(domain.scope, "REVOKED")
			for op, grant := range grants {
				resolve(grant, op, 403)
				request("POST", BrowserOwnerGrantPath, nil, cookies, expected, op, 403)
			}
			setScope(domain.scope, "ACTIVE")
			for _, op := range domain.operations {
				grants[op] = issue(op)
			}
			setScope("platform_policies", "REVOKED")
			for op, grant := range grants {
				resolve(grant, op, 403)
				request("POST", BrowserOwnerGrantPath, nil, cookies, expected, op, 403)
			}
			setScope(domain.scope, "REVOKED")
		}

		// A real permission withdrawal invalidates grants without changing the actor's session.
		if _, err = db.ExecContext(ctx, "UPDATE "+q("operator_permissions")+" SET state='REVOKED' WHERE actor_id=$1 AND permission='finance'", actor); err != nil {
			t.Fatal(err)
		}
		if access := readAccess(); len(access.Grants) != 0 || hasFinance(access) {
			t.Fatal("withdrawn Finance grant remained visible")
		}
		for operation, token := range issued {
			resolve(token, operation, 403)
			request("POST", BrowserOwnerGrantPath, nil, cookies, expected, operation, 403)
		}
		for _, token := range delegated {
			resolve(token, ops[3], 403)
		}
		request("GET", BrowserSessionPath, nil, cookies, "", "", 200)
		// Restore only the synthetic fixture permission, then prove refresh and retirement invalidate the exact access digest.
		if _, err = db.ExecContext(ctx, "UPDATE "+q("operator_permissions")+" SET state='ACTIVE' WHERE actor_id=$1 AND permission='finance'", actor); err != nil {
			t.Fatal(err)
		}
		previous := issue(ops[2])
		w = request("POST", BrowserRefreshPath, nil, cookies, expected, "", 200)
		if json.Unmarshal(w.Body.Bytes(), &state) != nil || state.FamilyID == nil || *state.FamilyID != family {
			t.Fatal("refresh replaced browser family")
		}
		cookies = w.Result().Cookies()
		resolve(previous, ops[2], 401)
		final := issue(ops[2])
		request("DELETE", BrowserSessionPath, nil, cookies, expected, "", 204)
		resolve(final, ops[2], 401)
		request("GET", BrowserOperatorAccessPath, nil, cookies, expected, "", 401)
		var active int
		if err = readback.QueryRowContext(ctx, "SELECT count(*) FROM "+q("auth_session_families")+" WHERE id=$1::uuid AND revoked_at IS NULL", family).Scan(&active); err != nil || active != 0 {
			t.Fatal("family survived retirement", err)
		}
		t.Log("OPERATOR_BROWSER_FINANCE_PASS: original WebAuthn RP, exact scoped ceremony, persistent cookie family, real Finance HR Catalog Operations Platform Policies permission withdrawal, independent DSH delegation, refresh and logout SQL readback")
	})
}
