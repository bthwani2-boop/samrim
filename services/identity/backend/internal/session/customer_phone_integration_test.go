package session

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func verifyPhoneAdmissionIntegration(t *testing.T, ctx context.Context, independent *sql.DB,
	owner *PostgresReader, schema string, exec func(string, ...any)) {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatal(err)
	}
	const phone = "+967770000032"
	ticket, code, err := owner.issuePhoneChallenge(ctx, key, phone)
	if err != nil {
		t.Fatal(err)
	}
	var limit *phoneChallengeLimit
	if _, _, err = owner.issuePhoneChallenge(ctx, key, phone); !errors.As(err, &limit) ||
		limit.retryAfterSeconds < 1 || limit.retryAfterSeconds > 60 {
		t.Fatal("phone cooldown did not reject:", err)
	}
	badCode := "000000"
	if code == badCode {
		badCode = "000001"
	}
	if _, err = owner.verifyPhoneChallenge(ctx, key, ticket, badCode); !errors.Is(err, ErrUnauthorized) {
		t.Fatal("incorrect proof did not reject:", err)
	}
	var wg sync.WaitGroup
	type proofResult struct {
		admission IssuedRoleSession
		err       error
	}
	results := make(chan proofResult, 12)
	for range cap(results) {
		wg.Go(func() {
			admission, err := owner.verifyPhoneChallenge(ctx, key, ticket, code)
			results <- proofResult{admission, err}
		})
	}
	wg.Wait()
	close(results)
	winners := 0
	var first IssuedRoleSession
	for result := range results {
		if result.err == nil {
			winners++
			first = result.admission
		} else if !errors.Is(result.err, ErrUnauthorized) {
			t.Fatal(result.err)
		}
	}
	if winners != 1 {
		t.Fatalf("one phone proof must issue one Customer credential: got %d", winners)
	}
	var actor string
	var sessions, attempts int
	if err = independent.QueryRowContext(ctx, "SELECT id FROM "+schema+".actors WHERE verified_phone=$1 AND verified_at IS NOT NULL", phone).Scan(&actor); err != nil {
		t.Fatal("verified actor missing in durable readback:", err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_sessions WHERE actor_id=$1 AND role='customer'", actor).Scan(&sessions); err != nil || sessions != 1 {
		t.Fatalf("unexpected durable session count %d: %v", sessions, err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT attempts FROM "+schema+".customer_phone_challenges WHERE phone=$1 AND consumed", phone).Scan(&attempts); err != nil || attempts != 2 {
		t.Fatalf("unexpected durable attempt count %d: %v", attempts, err)
	}

	firstAccess, err := bearerDigest("Bearer " + first.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	firstFamily, err := owner.StartPersistent(ctx, firstAccess)
	if err != nil {
		t.Fatal(err)
	}
	reentry, reentryCode, err := owner.issuePhoneChallenge(ctx, key, phone)
	if err != nil {
		t.Fatal("verified proof should allow an immediate sequential request:", err)
	}
	issued, err := owner.verifyPhoneChallenge(ctx, key, reentry, reentryCode)
	if err != nil {
		t.Fatal(err)
	}
	reader, err := NewPostgresReader(independent, schema)
	if err != nil {
		t.Fatal(err)
	}
	principal, err := NewVerifier(reader).Verify(ctx, "Bearer "+issued.AccessToken)
	if err != nil || principal.ActorID != actor || principal.Role != "customer" {
		t.Fatal("repeat phone proof selected a different actor or role")
	}
	if principal, err = reader.Lookup(ctx, firstAccess); err != nil || principal.ActorID != actor || principal.Role != "customer" {
		t.Fatalf("second phone proof invalidated the first Customer session: %+v %v", principal, err)
	}
	secondAccess, err := bearerDigest("Bearer " + issued.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	secondFamily, err := owner.StartPersistent(ctx, secondAccess)
	if err != nil {
		t.Fatal(err)
	}
	secondRefresh, err := bearerDigest("Bearer " + secondFamily.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	if err = owner.EndPersistent(ctx, secondRefresh, &SessionContext{ActorID: actor, Role: "customer", FamilyID: secondFamily.FamilyID}); err != nil {
		t.Fatal(err)
	}
	if _, err = reader.Lookup(ctx, secondAccess); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("logout left the second Customer session usable: %v", err)
	}
	firstRefresh, err := bearerDigest("Bearer " + firstFamily.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	renewed, err := owner.RotatePersistent(ctx, firstRefresh, &SessionContext{ActorID: actor, Role: "customer", FamilyID: firstFamily.FamilyID})
	if err != nil {
		t.Fatalf("logout prevented renewal on the other Customer device: %v", err)
	}
	renewedAccess, err := bearerDigest("Bearer " + renewed.AccessToken)
	if err != nil {
		t.Fatal(err)
	}

	exec("UPDATE "+schema+".actor_roles SET status='SUSPENDED' WHERE actor_id=$1 AND role='customer'", actor)
	if _, err = reader.Lookup(ctx, renewedAccess); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("suspended Customer kept a usable session: %v", err)
	}
	suspended, suspendedCode, err := owner.issuePhoneChallenge(ctx, key, phone)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = owner.verifyPhoneChallenge(ctx, key, suspended, suspendedCode); !errors.Is(err, ErrUnauthorized) {
		t.Fatal("suspended Customer regained a session:", err)
	}
	if _, _, err = owner.issuePhoneChallenge(ctx, key, phone); !errors.As(err, &limit) ||
		limit.retryAfterSeconds <= 60 || limit.retryAfterSeconds > 900 {
		t.Fatal("successful proof must not clear the aggregate send limit:", err)
	}
	// An SMTP error occurs after the challenge was committed but before its
	// ticket was returned. The unknown-delivery ticket must be unusable, and
	// the caller must be able to retry promptly without evading send limits.
	const undeliveredPhone = "+967770000033"
	failedTicket, failedCode, err := owner.issuePhoneChallenge(ctx, key, undeliveredPhone)
	if err != nil {
		t.Fatal(err)
	}
	if err = owner.cancelUndeliveredPhoneChallenge(ctx, failedTicket); err != nil {
		t.Fatal("failed SMTP delivery could not invalidate its ticket:", err)
	}
	if _, err = owner.verifyPhoneChallenge(ctx, key, failedTicket, failedCode); !errors.Is(err, ErrUnauthorized) {
		t.Fatal("undelivered challenge was still usable:", err)
	}
	retryTicket, retryCode, err := owner.issuePhoneChallenge(ctx, key, undeliveredPhone)
	if err != nil {
		t.Fatal("failed delivery unnecessarily blocks a prompt bounded retry:", err)
	}
	if retryTicket == failedTicket {
		t.Fatal("retry unexpectedly reused an invalidated ticket")
	}
	// A delayed cleanup from the failed send must not cancel the newer ticket.
	if err = owner.cancelUndeliveredPhoneChallenge(ctx, failedTicket); err != nil {
		t.Fatal("late cleanup of old ticket failed:", err)
	}
	var sends int
	if err = independent.QueryRowContext(ctx, "SELECT sends FROM "+schema+".customer_phone_challenges WHERE phone=$1", undeliveredPhone).Scan(&sends); err != nil || sends != 2 {
		t.Fatalf("send-rate bound bypassed on delivery failure: sends=%d err=%v", sends, err)
	}
	if _, err = owner.verifyPhoneChallenge(ctx, key, retryTicket, retryCode); err != nil {
		t.Fatal("fresh delivered proof failed:", err)
	}

	// Exercise the HTTP transport as well, not just the SQL compensation
	// command. Delivery is forced to fail on an unused loopback SMTP port.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deliveryTarget := listener.Addr().String()
	_ = listener.Close()
	const unavailablePhone = "+967770000034"
	ca, _ := phoneTestTrust(t, "127.0.0.1")
	handler, err := NewCustomerPhoneHandler(owner, hex.EncodeToString(key), deliveryTarget, false, unavailablePhone, ca, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, rejected := range []string{"+967770000035", "+12025550134"} {
		req := httptest.NewRequest(http.MethodPost, PhoneChallengePath, strings.NewReader(`{"phone":"`+rejected+`"}`))
		req.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, req)
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("unapproved number must fail before challenge creation: %d", recorder.Code)
		}
		var attempts int
		if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".customer_phone_challenges WHERE phone=$1", rejected).Scan(&attempts); err != nil || attempts != 0 {
			t.Fatalf("unapproved number wrote a challenge: rows=%d err=%v", attempts, err)
		}
	}
	req := httptest.NewRequest(http.MethodPost, PhoneChallengePath,
		strings.NewReader(`{"phone":"`+unavailablePhone+`"}`))
	req.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, req)
	if recorder.Code != http.StatusServiceUnavailable ||
		strings.Contains(recorder.Body.String(), "ticket") ||
		strings.Contains(recorder.Body.String(), "accessToken") {
		t.Fatalf("SMTP delivery error revealed a usable proof or wrong status: %d %s", recorder.Code, recorder.Body.String())
	}
	var abandonedTicket string
	var abandonedConsumed bool
	var abandonedSends int
	if err = independent.QueryRowContext(ctx, "SELECT ticket,consumed,sends FROM "+schema+
		".customer_phone_challenges WHERE phone=$1", unavailablePhone).
		Scan(&abandonedTicket, &abandonedConsumed, &abandonedSends); err != nil ||
		!abandonedConsumed || abandonedSends != 1 {
		t.Fatalf("HTTP SMTP failure did not persist invalidation or bounded send: consumed=%t sends=%d err=%v",
			abandonedConsumed, abandonedSends, err)
	}
	if _, _, err = owner.issuePhoneChallenge(ctx, key, unavailablePhone); err != nil {
		t.Fatal("failed HTTP delivery prevented prompt retry:", err)
	}
	// Exercise the actual HTTP boundary over a trusted TLS session. The
	// verification code is recovered only from the captured SMTP message;
	// neither the test nor the HTTP caller reads it from the database.
	const deliveredPhone = "+967770000036"
	trustedCA, peer := phoneTestTrust(t, "127.0.0.1")
	trustedListener := phoneSMTPListener(t)
	captured := capturePhoneSMTP(trustedListener, peer)
	trustedHandler, err := NewCustomerPhoneHandler(owner, hex.EncodeToString(key), trustedListener.Addr().String(), false, deliveredPhone, trustedCA, "http://localhost:8081")
	if err != nil {
		t.Fatal(err)
	}
	invoke := func(handler http.Handler, path, payload string, fields http.Header) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		for name, values := range fields {
			for _, value := range values {
				req.Header.Add(name, value)
			}
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}
	payload, err := json.Marshal(map[string]string{"phone": deliveredPhone})
	if err != nil {
		t.Fatal(err)
	}
	for _, fields := range []http.Header{
		{"Origin": {"http://localhost:8083"}},
		{"Cookie": {"synthetic=value"}},
		{"Authorization": {"Bearer synthetic"}},
		{"Sec-Fetch-Site": {"same-origin"}},
		{"Access-Control-Request-Method": {"POST"}},
	} {
		foreign := invoke(trustedHandler, PhoneChallengePath, string(payload), fields)
		if foreign.Code != http.StatusForbidden || foreign.Header().Get("Access-Control-Allow-Origin") != "" {
			t.Fatal("unadmitted phone challenge reached owner")
		}
	}
	var foreignRows int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".customer_phone_challenges WHERE phone=$1", deliveredPhone).Scan(&foreignRows); err != nil || foreignRows != 0 {
		t.Fatal("foreign browser created durable challenge")
	}
	response := invoke(trustedHandler, PhoneChallengePath, string(payload), http.Header{"Origin": {"http://localhost:8081"}})
	var delivered struct {
		Ticket string `json:"ticket"`
	}
	if response.Code != http.StatusCreated || response.Header().Get("Access-Control-Allow-Origin") != "http://localhost:8081" ||
		response.Header().Get("Access-Control-Allow-Credentials") != "" || json.Unmarshal(response.Body.Bytes(), &delivered) != nil ||
		!phoneTicket.MatchString(delivered.Ticket) {
		t.Fatalf("trusted SMTP challenge was not issued: status=%d", response.Code)
	}
	var wireCode string
	select {
	case message := <-captured:
		if message.err != nil || !strings.Contains(message.body, "\r\nPhone: "+deliveredPhone+"\r\n") {
			t.Fatal("trusted SMTP delivery was not captured")
		}
		_, suffix, found := strings.Cut(message.body, "\r\nCode: ")
		if !found {
			t.Fatal("trusted SMTP delivery omitted the code")
		}
		wireCode = strings.TrimSuffix(suffix, "\r\n")
	case <-ctx.Done():
		t.Fatal("trusted SMTP delivery did not complete")
	}
	if !phoneCode.MatchString(wireCode) {
		t.Fatal("invalid delivered verification code")
	}
	verifyPayload := `{"ticket":"` + delivered.Ticket + `","code":"` + wireCode + `"}`
	for _, fields := range []http.Header{
		{"Origin": {"http://localhost:8081"}},
		{"Cookie": {"synthetic=value"}},
		{"Authorization": {"Bearer synthetic"}},
		{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Mode": {"cors"}},
		{"Access-Control-Request-Method": {"POST"}},
	} {
		browserVerify := invoke(trustedHandler, PhoneVerifyPath, verifyPayload, fields)
		if browserVerify.Code != http.StatusForbidden || browserVerify.Header().Get("Access-Control-Allow-Origin") != "" ||
			strings.Contains(browserVerify.Body.String(), "accessToken") {
			t.Fatal("unadmitted verification could receive a native credential")
		}
	}
	var browserConsumed bool
	if err = independent.QueryRowContext(ctx, "SELECT consumed FROM "+schema+".customer_phone_challenges WHERE phone=$1", deliveredPhone).Scan(&browserConsumed); err != nil || browserConsumed {
		t.Fatal("browser rejection consumed a native proof")
	}
	verified := invoke(trustedHandler, PhoneVerifyPath, verifyPayload, http.Header{"Sec-Fetch-Mode": {"cors"}})
	var credential struct {
		AccessToken string `json:"accessToken"`
	}
	if verified.Code != http.StatusOK || json.Unmarshal(verified.Body.Bytes(), &credential) != nil || credential.AccessToken == "" {
		t.Fatalf("trusted SMTP proof was not verified: status=%d", verified.Code)
	}
	verifiedPrincipal, err := NewVerifier(reader).Verify(ctx, "Bearer "+credential.AccessToken)
	if err != nil || verifiedPrincipal.Role != "customer" {
		t.Fatal("delivered proof did not issue a valid Customer session")
	}
	var persistedActor string
	var persistedSessions int
	var persistedConsumed bool
	if err = independent.QueryRowContext(ctx, "SELECT id FROM "+schema+".actors WHERE verified_phone=$1 AND verified_at IS NOT NULL", deliveredPhone).Scan(&persistedActor); err != nil || persistedActor != verifiedPrincipal.ActorID {
		t.Fatal("trusted SMTP proof lacks independent actor readback")
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_sessions WHERE actor_id=$1 AND role='customer'", persistedActor).Scan(&persistedSessions); err != nil || persistedSessions != 1 {
		t.Fatal("trusted SMTP proof lacks a unique durable session")
	}
	if err = independent.QueryRowContext(ctx, "SELECT consumed FROM "+schema+".customer_phone_challenges WHERE phone=$1", deliveredPhone).Scan(&persistedConsumed); err != nil || !persistedConsumed {
		t.Fatal("trusted SMTP proof was not durably consumed")
	}
	if replay := invoke(trustedHandler, PhoneVerifyPath, verifyPayload, nil); replay.Code != http.StatusUnauthorized {
		t.Fatalf("trusted SMTP proof was reusable: status=%d", replay.Code)
	}
	t.Log("IDENTITY_PHONE_TLS_HTTP_DURABLE_PASS")

	// A wrong trust anchor must fail at TLS, compensate the committed
	// challenge, retain the send counter and disclose neither code nor ticket.
	const untrustedPhone = "+967770000037"
	untrustedListener := phoneSMTPListener(t)
	untrustedCapture := capturePhoneSMTP(untrustedListener, peer)
	wrongCA, _ := phoneTestTrust(t, "127.0.0.1")
	untrustedHandler, err := NewCustomerPhoneHandler(owner, hex.EncodeToString(key), untrustedListener.Addr().String(), false, untrustedPhone, wrongCA, "")
	if err != nil {
		t.Fatal(err)
	}
	refused := invoke(untrustedHandler, PhoneChallengePath, `{"phone":"`+untrustedPhone+`"}`, nil)
	if refused.Code != http.StatusServiceUnavailable || strings.Contains(refused.Body.String(), "ticket") {
		t.Fatalf("untrusted SMTP did not fail closed: status=%d", refused.Code)
	}
	select {
	case message := <-untrustedCapture:
		if message.err == nil || message.body != "" {
			t.Fatal("untrusted peer received SMTP data")
		}
	case <-ctx.Done():
		t.Fatal("untrusted connection did not finish")
	}
	var refusedConsumed bool
	var refusedSends int
	if err = independent.QueryRowContext(ctx, "SELECT consumed,sends FROM "+schema+".customer_phone_challenges WHERE phone=$1", untrustedPhone).Scan(&refusedConsumed, &refusedSends); err != nil || !refusedConsumed || refusedSends != 1 {
		t.Fatal("TLS failure was not compensated durably")
	}
	if _, _, err = owner.issuePhoneChallenge(ctx, key, untrustedPhone); err != nil {
		t.Fatal("TLS rejection prevented prompt bounded retry")
	}
	t.Log("IDENTITY_PHONE_TLS_DENIAL_COMPENSATION_PASS")
	t.Log("IDENTITY_PHONE_ADMISSION_DURABLE_RACE_PASS")
}
