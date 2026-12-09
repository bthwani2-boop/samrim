package session

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const browserTestOrigin = "http://customer.bthwani.localhost:8081"
const browserTestOwner = "http://identity.bthwani.localhost:3211"

func browserTestRequest(method, path, origin, body string) *http.Request {
	r := httptest.NewRequest(method, browserTestOwner+path, strings.NewReader(body))
	r.Header.Set("Origin", origin)
	r.Header.Set("Sec-Fetch-Site", "same-site")
	r.Header.Set("Sec-Fetch-Mode", "cors")
	r.Header.Set("Sec-Fetch-Dest", "empty")
	r.Header.Set("X-Bthwani-Session", "1")
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	return r
}

func TestBrowserSessionAdmission(t *testing.T) {
	h, err := NewBrowserSessionHandler(&customerPhoneHandler{owner: &PostgresReader{}, browserOrigins: map[string]struct{}{browserTestOrigin: {}}}, nil, nil, browserTestOwner, false, BrowserOperatorEnrollment{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		change func(*http.Request)
		status int
	}{
		{"guest", func(r *http.Request) {}, 200},
		{"origin", func(r *http.Request) { r.Header.Set("Origin", "http://customer.bthwani.localhost:8082") }, 403},
		{"other host", func(r *http.Request) { r.Host = "127.0.0.1:3211" }, 403},
		{"marker", func(r *http.Request) { r.Header.Del("X-Bthwani-Session") }, 403},
		{"native bearer", func(r *http.Request) { r.Header.Set("Authorization", "Bearer x") }, 403},
		{"duplicate origin", func(r *http.Request) { r.Header.Add("Origin", browserTestOrigin) }, 403},
		{"cross site", func(r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") }, 403},
		{"preflight", func(r *http.Request) {
			r.Method = "OPTIONS"
			r.Header.Del("X-Bthwani-Session")
			r.Header.Set("Access-Control-Request-Method", "GET")
			r.Header.Set("Access-Control-Request-Headers", "x-bthwani-session")
		}, 204},
		{"bad preflight", func(r *http.Request) {
			r.Method = "OPTIONS"
			r.Header.Del("X-Bthwani-Session")
			r.Header.Set("Access-Control-Request-Method", "GET")
			r.Header.Set("Access-Control-Request-Headers", "authorization,x-bthwani-session")
		}, 403},
		{"duplicate cookie", func(r *http.Request) {
			r.Header.Set("Cookie", "__Host-bthwani-customer-access=a; __Host-bthwani-customer-access=b")
		}, 400},
		{"missing logout cookie", func(r *http.Request) { r.Method = "DELETE" }, 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := browserTestRequest("GET", BrowserSessionPath, browserTestOrigin, "")
			tc.change(r)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("status %d want %d", w.Code, tc.status)
			}
			if tc.status == 403 && w.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatal("denied transport granted CORS")
			}
		})
	}
}

func TestBrowserCredentialPurpose(t *testing.T) {
	s, err := newBrowserSessionScope(browserTestOrigin, browserTestOwner, "customer")
	if err != nil {
		t.Fatal(err)
	}
	secret, d, err := mintSessionToken(&s, browserAccessPurpose)
	if err != nil {
		t.Fatal(err)
	}
	other, err := newBrowserSessionScope("http://merchant.bthwani.localhost:8082", browserTestOwner, "merchant")
	if err != nil {
		t.Fatal(err)
	}
	native, _ := bearerDigest("Bearer " + secret)
	refresh, _ := s.credential(secret, browserRefreshPurpose)
	foreign, _ := other.credential(secret, browserAccessPurpose)
	if d == native || d == refresh || d == foreign {
		t.Fatal("credential purpose collapsed")
	}
	w := httptest.NewRecorder()
	s.setCookies(w, PersistentRotation{FamilyID: "01234567-89ab-4def-8123-456789abcdef", AccessToken: secret,
		SessionExpiresAt: time.Now().Add(time.Minute), RefreshToken: secret, RefreshExpiresAt: time.Now().Add(time.Hour)})
	if len(w.Result().Cookies()) != 2 {
		t.Fatal("missing cookies")
	}
	for _, c := range w.Result().Cookies() {
		if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode || c.Path != "/" || c.Domain != "" || c.MaxAge <= 0 {
			t.Fatal("unsafe cookie")
		}
	}
}

func testBrowserOwnerPostgres(t *testing.T) {
	db, ctx, schema, fixtureURL := freshIdentityFixture(t, identityRefreshFixture)
	owner, err := NewPostgresReader(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	key := bytes.Repeat([]byte{9}, 32)
	const merchantOrigin = "http://merchant.bthwani.localhost:8082"
	const captainOrigin = "http://captain.bthwani.localhost:8083"
	// Exercise real Identity storage and the native peer transport. The DSH
	// approval itself is a synthetic fixture, not production standing proof.
	peer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		digest, err := bearerDigest(req.Header.Get("Authorization"))
		if err != nil || req.URL.Path != "/v1/actors/me/captain-eligibility" {
			w.WriteHeader(401)
			return
		}
		p, err := owner.Lookup(req.Context(), digest)
		if err != nil || p.Role != "customer" {
			w.WriteHeader(401)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"actorId": p.ActorID, "status": "APPROVED", "version": 1})
	}))
	defer peer.Close()
	standing, err := NewCaptainStandingHTTP(peer.URL)
	if err != nil {
		t.Fatal(err)
	}
	phone := &customerPhoneHandler{owner: owner, key: key, browserOrigins: map[string]struct{}{browserTestOrigin: {}, merchantOrigin: {}, captainOrigin: {}}}
	captainAdmission := NewCaptainAdmission(owner, standing)
	h, err := NewBrowserSessionHandler(phone, captainAdmission, nil, browserTestOwner, false, BrowserOperatorEnrollment{})
	if err != nil {
		t.Fatal(err)
	}
	login := func(origin, number string, staleCookies ...*http.Cookie) ([]*http.Cookie, Principal) {
		ticket, code, err := owner.issuePhoneChallenge(ctx, key, number)
		if err != nil {
			t.Fatal(err)
		}
		payload, _ := json.Marshal(map[string]string{"ticket": ticket, "code": code})
		r := browserTestRequest("POST", BrowserPhoneVerifyPath, origin, string(payload))
		for _, cookie := range staleCookies {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("verification status %d", w.Code)
		}
		var state browserState
		if err = json.Unmarshal(w.Body.Bytes(), &state); err != nil || state.Session == nil {
			t.Fatal("principal missing")
		}
		cookies := w.Result().Cookies()
		if len(cookies) != 2 {
			t.Fatal("cookie pair missing")
		}
		for _, c := range cookies {
			if strings.Contains(w.Body.String(), c.Value) {
				t.Fatal("secret disclosed in JSON")
			}
			native, _ := bearerDigest("Bearer " + c.Value)
			if _, err = owner.Lookup(ctx, native); err == nil {
				t.Fatal("browser credential accepted as native")
			}
		}
		return cookies, *state.Session
	}
	captainCookies, captain := login(captainOrigin, "+967770000014")
	if captain.Role != "captain" {
		t.Fatal("Captain login did not issue Captain role")
	}
	captainRead := func(method, path, context, operation string, cookies []*http.Cookie) *httptest.ResponseRecorder {
		r := browserTestRequest(method, path, captainOrigin, "")
		if context != "" {
			r.Header.Set("X-Session-Context", context)
		}
		if operation != "" {
			r.Header.Set(ownerOperationHeader, operation)
		}
		for _, cookie := range cookies {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	var captainState browserState
	if w := captainRead("GET", BrowserSessionPath, "", "", captainCookies); w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &captainState) != nil || captainState.FamilyID == nil {
		t.Fatal("Captain family missing", w.Code)
	}
	captainContext := "captain:" + captain.ActorID + ":" + *captainState.FamilyID
	if w := captainRead("POST", BrowserOwnerGrantPath, captainContext, "listCurrentCustomerCarts", captainCookies); w.Code != 403 {
		t.Fatal("Captain received Customer grant", w.Code)
	}
	var captainGrant struct{ Grant string }
	if w := captainRead("POST", BrowserOwnerGrantPath, captainContext, "getCurrentCaptainStanding", captainCookies); w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &captainGrant) != nil || captainGrant.Grant == "" {
		t.Fatal("Captain grant missing", w.Code)
	}
	resolveCaptain := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", OwnerGrantReadPath, nil)
		r.Header.Set(ownerOperationHeader, "getCurrentCaptainStanding")
		r.Header.Set("Authorization", "Bearer "+captainGrant.Grant)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := resolveCaptain(); w.Code != 200 || !strings.Contains(w.Body.String(), captain.ActorID) {
		t.Fatal("Captain grant did not resolve", w.Code)
	}

	// Native and browser re-entry must preserve independent families in both
	// directions, including access, refresh and existing owner grants.
	nativeTicket, nativeCode, err := owner.issuePhoneChallenge(ctx, key, "+967770000014")
	if err != nil {
		t.Fatal(err)
	}
	nativeSource, err := owner.verifyPhoneChallenge(ctx, key, nativeTicket, nativeCode)
	if err != nil {
		t.Fatal(err)
	}
	nativeSession, err := captainAdmission.Resume(ctx, "Bearer "+nativeSource.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	nativeAccess, err := bearerDigest("Bearer " + nativeSession.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	nativeFamily, err := owner.StartPersistent(ctx, nativeAccess)
	if err != nil {
		t.Fatal(err)
	}
	if w := resolveCaptain(); w.Code != 200 {
		t.Fatal("native login retired existing browser family", w.Code)
	}
	secondCaptainCookies, secondCaptain := login(captainOrigin, "+967770000014")
	if secondCaptain.ActorID != captain.ActorID || secondCaptain.Role != "captain" {
		t.Fatal("Captain browser reentry changed principal")
	}
	var secondCaptainState browserState
	if w := captainRead("GET", BrowserSessionPath, "", "", secondCaptainCookies); w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &secondCaptainState) != nil || secondCaptainState.FamilyID == nil || *secondCaptainState.FamilyID == *captainState.FamilyID {
		t.Fatal("browser reentry did not establish a distinct family", w.Code)
	}
	if p, err := owner.Lookup(ctx, nativeAccess); err != nil || p.ActorID != captain.ActorID || p.Role != "captain" {
		t.Fatalf("browser login retired native access: %+v %v", p, err)
	}
	nativeRefresh, err := bearerDigest("Bearer " + nativeFamily.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	nativeContext := &SessionContext{ActorID: captain.ActorID, Role: "captain", FamilyID: nativeFamily.FamilyID}
	nativeRotation, err := owner.RotatePersistent(ctx, nativeRefresh, nativeContext)
	if err != nil {
		t.Fatalf("browser login retired native refresh: %v", err)
	}
	rotatedRefresh, err := bearerDigest("Bearer " + nativeRotation.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	rotatedAccess, err := bearerDigest("Bearer " + nativeRotation.AccessToken)
	if err != nil {
		t.Fatal(err)
	}
	if w := resolveCaptain(); w.Code != 200 {
		t.Fatal("native refresh retired browser grant", w.Code)
	}
	captainGrants := make(map[string]string)
	resolveScopedGrant := func(token, operation string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", OwnerGrantReadPath, nil)
		r.Header.Set(ownerOperationHeader, operation)
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	for _, operation := range []string{"listCurrentActorNotifications", "markCurrentActorNotificationRead", "getCurrentCaptainPersonalFundingBalance", "listCurrentCaptainPersonalFundingTransactions", "getCurrentCaptainCodCoverage", "getCurrentCaptainCodHold"} {
		var receipt struct{ Grant string }
		w := captainRead("POST", BrowserOwnerGrantPath, captainContext, operation, captainCookies)
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &receipt) != nil || receipt.Grant == "" || len(w.Result().Cookies()) != 0 {
			t.Fatal("notification grant issuance", operation, w.Code)
		}
		captainGrants[operation] = receipt.Grant
		if w := resolveScopedGrant(receipt.Grant, operation); w.Code != 200 || !strings.Contains(w.Body.String(), captain.ActorID) || !strings.Contains(w.Body.String(), "captain") {
			t.Fatal("notification grant resolution", operation, w.Code)
		}
		if w := resolveScopedGrant(receipt.Grant, "getCurrentCaptainStanding"); w.Code != 401 {
			t.Fatal("notification grant crossed operation", w.Code)
		}
	}
	if w := resolveScopedGrant(captainGrants["listCurrentActorNotifications"], "markCurrentActorNotificationRead"); w.Code != 401 {
		t.Fatal("read grant authorized mutation", w.Code)
	}
	if w := captainRead("DELETE", BrowserSessionPath, captainContext, "", captainCookies); w.Code != 204 {
		t.Fatal("Captain retirement failed", w.Code)
	}
	if w := resolveCaptain(); w.Code != 401 {
		t.Fatal("Captain grant survived logout", w.Code)
	}
	if w := captainRead("GET", BrowserSessionPath, "", "", secondCaptainCookies); w.Code != 200 {
		t.Fatal("browser logout retired another browser family", w.Code)
	}
	if p, err := owner.Lookup(ctx, rotatedAccess); err != nil || p.ActorID != captain.ActorID || p.Role != "captain" {
		t.Fatalf("browser logout retired native access: %+v %v", p, err)
	}
	secondCaptainContext := "captain:" + secondCaptain.ActorID + ":" + *secondCaptainState.FamilyID
	if w := captainRead("POST", BrowserRefreshPath, secondCaptainContext, "", secondCaptainCookies); w.Code != 200 {
		t.Fatal("second browser family could not refresh", w.Code)
	} else {
		secondCaptainCookies = w.Result().Cookies()
	}
	if p, err := owner.Lookup(ctx, rotatedAccess); err != nil || p.ActorID != captain.ActorID || p.Role != "captain" {
		t.Fatalf("browser refresh retired native access: %+v %v", p, err)
	}
	if err := owner.EndPersistent(ctx, rotatedRefresh, nativeContext); err != nil {
		t.Fatal(err)
	}
	if _, err := owner.Lookup(ctx, rotatedAccess); !errors.Is(err, ErrUnauthorized) {
		t.Fatal("native logout did not retire its access")
	}
	if w := captainRead("GET", BrowserSessionPath, "", "", secondCaptainCookies); w.Code != 200 {
		t.Fatal("native logout retired browser family", w.Code)
	}
	for operation, token := range captainGrants {
		if w := resolveScopedGrant(token, operation); w.Code != 401 {
			t.Fatal("notification grant survived logout", operation, w.Code)
		}
	}
	first, p := login(browserTestOrigin, "+967770000011")
	second, _ := login(browserTestOrigin, "+967770000012")
	merchantCookies, merchant := login(merchantOrigin, "+967770000013")
	_, resumed := login(merchantOrigin, "+967770000013")
	if resumed.ActorID != merchant.ActorID || resumed.Role != "merchant" {
		t.Fatal("merchant re-entry changed the actor or role")
	}
	merchantRequest := func(method, path, operation, expected string) *httptest.ResponseRecorder {
		r := browserTestRequest(method, path, merchantOrigin, "")
		for _, cookie := range merchantCookies {
			r.AddCookie(cookie)
		}
		if operation != "" {
			r.Header.Set(ownerOperationHeader, operation)
		}
		if expected != "" {
			r.Header.Set("X-Session-Context", expected)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	var merchantState browserState
	if w := merchantRequest("GET", BrowserSessionPath, "", ""); w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &merchantState) != nil || merchantState.FamilyID == nil {
		t.Fatal("Merchant family missing")
	}
	merchantContext := "merchant:" + merchant.ActorID + ":" + *merchantState.FamilyID
	type merchantReceipt struct {
		Principal
		StandingGrant string `json:"standingGrant"`
	}
	var merchantProofs []struct{ operation, grant, standing string }
	for _, operation := range []string{"getOwnedMerchantCommercialAgreementReview", "recordIsolatedMerchantAgreementDecision"} {
		var grant struct{ Grant string }
		w := merchantRequest("POST", BrowserOwnerGrantPath, operation, merchantContext)
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &grant) != nil || grant.Grant == "" {
			t.Fatal("Merchant grant not issued", operation, w.Code)
		}
		w = resolveScopedGrant(grant.Grant, operation)
		var receipt merchantReceipt
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &receipt) != nil || receipt.ActorID != merchant.ActorID || receipt.Role != "merchant" || receipt.StandingGrant == "" || receipt.StandingGrant == grant.Grant {
			t.Fatal("Merchant delegated read missing", operation, w.Code)
		}
		w = resolveScopedGrant(receipt.StandingGrant, "listCurrentMerchantStores")
		var directory Principal
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &directory) != nil || directory.ActorID != merchant.ActorID || directory.ExpiresAt.After(receipt.ExpiresAt) {
			t.Fatal("DSH directory scope invalid", w.Code)
		}
		if w := resolveScopedGrant(receipt.StandingGrant, "recordIsolatedMerchantAgreementDecision"); w.Code != 401 {
			t.Fatal("Directory read authorized WLT decision", w.Code)
		}
		if w := resolveScopedGrant(grant.Grant, "listCurrentMerchantStores"); w.Code != 401 {
			t.Fatal("WLT grant crossed DSH destination", w.Code)
		}
		merchantProofs = append(merchantProofs, struct{ operation, grant, standing string }{operation, grant.Grant, receipt.StandingGrant})
	}
	readback, err := sql.Open("postgres", fixtureURL)
	if err != nil {
		t.Fatal(err)
	}
	defer readback.Close()
	for _, check := range []struct {
		actor, role string
		count       int
	}{{p.ActorID, "customer", 1}, {merchant.ActorID, "merchant", 2}} {
		var accesses, families int
		err := readback.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM "+schema+".auth_sessions WHERE actor_id=$1), "+
			"(SELECT count(*) FROM "+schema+".auth_session_families WHERE actor_id=$1 AND role=$2 AND revoked_at IS NULL)",
			check.actor, check.role).Scan(&accesses, &families)
		if err != nil || accesses != check.count || families != check.count {
			t.Fatalf("%s issuance created unexpected access or family rows: access=%d families=%d error=%v", check.role, accesses, families, err)
		}
	}
	// A same-actor renewal must retire both the operation and the delegated
	// directory grant before they can be used on a different request.
	if w := merchantRequest("POST", BrowserRefreshPath, "", merchantContext); w.Code != 200 {
		t.Fatal("Merchant renewal failed", w.Code)
	}
	for _, proof := range merchantProofs {
		if w := resolveScopedGrant(proof.grant, proof.operation); w.Code != 401 {
			t.Fatal("WLT grant survived rotation", w.Code)
		}
		if w := resolveScopedGrant(proof.standing, "listCurrentMerchantStores"); w.Code != 401 {
			t.Fatal("delegated DSH grant survived rotation", w.Code)
		}
	}
	request := func(method, path, expected string, cookies []*http.Cookie) *httptest.ResponseRecorder {
		r := browserTestRequest(method, path, browserTestOrigin, "")
		if path == BrowserOwnerGrantPath {
			r.Header.Set(ownerOperationHeader, "listCurrentCustomerCarts")
		}
		for _, c := range cookies {
			r.AddCookie(c)
		}
		if expected != "" {
			r.Header.Set("X-Session-Context", expected)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := request("GET", BrowserSessionPath, "", first); w.Code != 200 || !strings.Contains(w.Body.String(), p.ActorID) {
		t.Fatal("reload denied", w.Code)
	}
	const grantPath = BrowserOwnerGrantPath
	var firstState browserState
	if err := json.Unmarshal(request("GET", BrowserSessionPath, "", first).Body.Bytes(), &firstState); err != nil || firstState.FamilyID == nil {
		t.Fatal("grant source has no family")
	}
	firstContext := "customer:" + p.ActorID + ":" + *firstState.FamilyID
	if w := request("POST", grantPath, firstContext, second); w.Code != 409 {
		t.Fatal("grant accepted another family", w.Code)
	}
	ownerGrants := map[string]string{}
	for _, operation := range []string{"listCurrentActorNotifications", "markCurrentActorNotificationRead", "listCurrentCustomerOrders", "readOrderPreparation", "getCurrentCustomerWalletBalance", "listCurrentCustomerWalletTransactions", "getCurrentCustomerOrderPaymentAllocation"} {
		r := browserTestRequest("POST", grantPath, browserTestOrigin, "")
		r.Header.Set(ownerOperationHeader, operation)
		r.Header.Set("X-Session-Context", firstContext)
		for _, c := range first {
			r.AddCookie(c)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		var receipt struct{ Grant string }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &receipt) != nil || receipt.Grant == "" {
			t.Fatal("Customer owner grant issuance", operation, w.Code)
		}
		ownerGrants[operation] = receipt.Grant
		if operation == "getCurrentCustomerWalletBalance" {
			if wrong := resolveScopedGrant(receipt.Grant, "listCurrentCustomerCarts"); wrong.Code != 401 {
				t.Fatal("WLT grant crossed DSH destination", wrong.Code)
			}
		}
		if w := resolveScopedGrant(receipt.Grant, operation); w.Code != 200 || !strings.Contains(w.Body.String(), p.ActorID) || !strings.Contains(w.Body.String(), "customer") {
			t.Fatal("Customer owner grant resolution", operation, w.Code)
		}
	}
	w := request("POST", grantPath, firstContext, first)
	var grant struct {
		Grant string `json:"grant"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &grant); w.Code != 200 || err != nil || grant.Grant == "" || len(w.Result().Cookies()) != 0 {
		t.Fatal("cart grant issuance failed", w.Code)
	}
	resolve := func(handler http.Handler, path, token string, browser bool) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", path, nil)
		if path == OwnerGrantReadPath {
			r.Header.Set(ownerOperationHeader, "listCurrentCustomerCarts")
		}
		if browser {
			r.Header.Set("Origin", browserTestOrigin)
		}
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if w := resolve(h, OwnerGrantReadPath, grant.Grant, false); w.Code != 200 || !strings.Contains(w.Body.String(), p.ActorID) {
		t.Fatal("cart grant did not resolve its Customer", w.Code)
	}
	wrongPurpose := httptest.NewRequest("GET", OwnerGrantReadPath, nil)
	wrongPurpose.Header.Set("Authorization", "Bearer "+grant.Grant)
	wrongPurpose.Header.Set(ownerOperationHeader, "getCurrentCaptainStanding")
	denied := httptest.NewRecorder()
	h.ServeHTTP(denied, wrongPurpose)
	if denied.Code != 401 {
		t.Fatal("Customer grant crossed role and operation", denied.Code)
	}
	if w := resolve(h, OwnerGrantReadPath, grant.Grant, true); w.Code != 403 {
		t.Fatal("browser entered peer transport", w.Code)
	}
	if w := resolve(NewHandler(NewVerifier(owner)), "/v1/sessions/current", grant.Grant, false); w.Code != 401 {
		t.Fatal("cart grant entered native session transport", w.Code)
	}
	mixed := []*http.Cookie{first[0], second[1]}
	if w := request("POST", BrowserRefreshPath, "", mixed); w.Code != 409 || len(w.Result().Cookies()) != 0 {
		t.Fatal("mixed family accepted", w.Code)
	}
	if w := request("POST", BrowserRefreshPath, "", first); w.Code != 409 || len(w.Result().Cookies()) != 0 {
		t.Fatal("renewal without a family expectation changed live cookies", w.Code)
	}
	w = request("POST", BrowserRefreshPath, firstContext, first)
	if w.Code != 200 {
		t.Fatal("renew denied", w.Code)
	}
	if w := resolve(h, OwnerGrantReadPath, grant.Grant, false); w.Code != 401 {
		t.Fatal("cart grant survived access rotation", w.Code)
	}
	for operation, token := range ownerGrants {
		if w := resolveScopedGrant(token, operation); w.Code != 401 {
			t.Fatal("owner grant survived access rotation", operation, w.Code)
		}
	}
	rotated := w.Result().Cookies()
	if len(rotated) != 2 || rotated[0].Value == first[0].Value || rotated[1].Value == first[1].Value {
		t.Fatal("rotation did not replace both credentials")
	}
	w = request("GET", BrowserSessionPath, "", first)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "\"session\":null") {
		t.Fatal("retired access still active", w.Code)
	}
	observed := request("GET", BrowserSessionPath, "", rotated)
	var rotatedState browserState
	if err := json.Unmarshal(observed.Body.Bytes(), &rotatedState); err != nil || rotatedState.FamilyID == nil {
		t.Fatal("observed family missing")
	}
	replacement, replacementPrincipal := login(browserTestOrigin, "+967770000011", first[0])
	if replacementPrincipal.ActorID != p.ActorID {
		t.Fatal("access-only stale cookie prevented same-actor re-entry")
	}
	staleFamily := "customer:" + p.ActorID + ":" + *rotatedState.FamilyID
	for _, operation := range []struct{ method, path string }{
		{"POST", BrowserRefreshPath}, {"DELETE", BrowserSessionPath},
	} {
		for _, replacementCookies := range [][]*http.Cookie{replacement, replacement[:1]} {
			if operation.method == "POST" && len(replacementCookies) == 1 {
				continue // renewal requires its refresh credential
			}
			w := request(operation.method, operation.path, staleFamily, replacementCookies)
			if w.Code != 409 || len(w.Result().Cookies()) != 0 {
				t.Fatalf("%s accepted a stale family of the same actor: %d", operation.method, w.Code)
			}
		}
	}
	// Recovery with refresh only is scoped to the same installed family.
	w = request("DELETE", BrowserSessionPath, "", rotated[1:])
	if w.Code != 204 {
		t.Fatal("recovery denied", w.Code)
	}
	w = request("GET", BrowserSessionPath, "", rotated)
	if w.Code != 200 || !strings.Contains(w.Body.String(), "\"session\":null") {
		t.Fatal("retired family still active")
	}
	w = request("GET", BrowserSessionPath, "", second)
	if w.Code != 200 || strings.Contains(w.Body.String(), "\"session\":null") {
		t.Fatal("other family retired")
	}
	w = request("GET", BrowserSessionPath, "", replacement)
	if w.Code != 200 || strings.Contains(w.Body.String(), "\"session\":null") {
		t.Fatal("recovery retired another family of the same actor")
	}
	// Losing a successful rotation response leaves both old cookies installed.
	// Explicit recovery must revoke the replacement issued for that family.
	var secondState browserState
	observed = request("GET", BrowserSessionPath, "", second)
	if err := json.Unmarshal(observed.Body.Bytes(), &secondState); err != nil || secondState.Session == nil || secondState.FamilyID == nil {
		t.Fatal("second family's context missing")
	}
	next := request("POST", BrowserRefreshPath, "", second[1:])
	if next.Code != 200 || len(next.Result().Cookies()) != 2 {
		t.Fatal("rotation for lost-response recovery failed", next.Code)
	}
	secondContext := "customer:" + secondState.Session.ActorID + ":" + *secondState.FamilyID
	assertBrowserForeign := func(state, expectation string, cookies []*http.Cookie) {
		t.Helper()
		for _, operation := range []struct{ method, path string }{{"DELETE", BrowserSessionPath}, {"POST", BrowserRefreshPath}} {
			w := request(operation.method, operation.path, expectation, cookies)
			if w.Code != 409 || len(w.Result().Cookies()) != 0 || !strings.Contains(w.Body.String(), "SESSION_CONTEXT_CHANGED") {
				t.Errorf("%s %s foreign browser family: status=%d cookies=%d", state, operation.method, w.Code, len(w.Result().Cookies()))
			}
		}
	}
	assertBrowserForeign("revoked family", secondContext, rotated[1:])
	assertBrowserForeign("recently consumed", staleFamily, second[1:])
	// A refresh-only retry after a clock regression must not turn an uncertain
	// chronology into replay revocation or clear the browser's installed pair.
	browserScope := browserSessionScope{origin: browserTestOrigin, owner: browserTestOwner, role: "customer"}
	oldRefresh, err := browserScope.credential(second[1].Value, browserRefreshPurpose)
	if err != nil {
		t.Fatal(err)
	}
	var settledAt time.Time
	if err = db.QueryRowContext(ctx, "SELECT consumed_at FROM "+schema+".auth_refresh_tokens WHERE token_digest=$1", oldRefresh[:]).Scan(&settledAt); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".auth_refresh_tokens SET consumed_at=clock_timestamp()+interval '2 minutes' WHERE token_digest=$1", oldRefresh[:]); err != nil {
		t.Fatal(err)
	}
	assertBrowserForeign("uncertain chronology", staleFamily, second[1:])
	for _, operation := range []struct{ method, path string }{{"DELETE", BrowserSessionPath}, {"POST", BrowserRefreshPath}} {
		w := request(operation.method, operation.path, secondContext, second[1:])
		if w.Code != 503 || len(w.Result().Cookies()) != 0 || !strings.Contains(w.Body.String(), "OWNER_UNAVAILABLE") {
			t.Errorf("uncertain browser chronology %s: status=%d cookie changes=%d", operation.method, w.Code, len(w.Result().Cookies()))
		}
		var winner browserState
		w = request("GET", BrowserSessionPath, "", next.Result().Cookies())
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &winner) != nil || winner.Session == nil || winner.FamilyID == nil || *winner.FamilyID != *secondState.FamilyID {
			t.Fatal("uncertain chronology lost winning browser family")
		}
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".auth_refresh_tokens SET consumed_at=$2 WHERE token_digest=$1", oldRefresh[:], settledAt); err != nil {
		t.Fatal(err)
	}
	if w := request("DELETE", BrowserSessionPath, secondContext, []*http.Cookie{replacement[0], second[1]}); w.Code != 409 || len(w.Result().Cookies()) != 0 {
		t.Fatal("recovery accepted a current access credential from another family", w.Code)
	}
	if w := request("DELETE", BrowserSessionPath, "", second); w.Code != 204 {
		t.Fatal("recovery rejected the previously installed pair", w.Code)
	}
	w = request("GET", BrowserSessionPath, "", next.Result().Cookies())
	if w.Code != 200 || !strings.Contains(w.Body.String(), "\"session\":null") {
		t.Fatal("replacement credentials survived recovery", w.Code)
	}
}

func TestOwnerGrantPreflightRequiresExactSelectorAndFamily(t *testing.T) {
	h, err := NewBrowserSessionHandler(&customerPhoneHandler{owner: &PostgresReader{}, browserOrigins: map[string]struct{}{browserTestOrigin: {}}}, nil, nil, browserTestOwner, false, BrowserOperatorEnrollment{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		fields string
		status int
	}{
		{"x-bthwani-session,x-bthwani-owner-operation,x-session-context", 204},
		{"x-bthwani-session,x-session-context", 403},
		{"x-bthwani-session,x-bthwani-owner-operation", 403},
		{"x-bthwani-session,x-bthwani-owner-operation,x-session-context,authorization", 403},
	} {
		r := browserTestRequest("OPTIONS", BrowserOwnerGrantPath, browserTestOrigin, "")
		r.Header.Del("X-Bthwani-Session")
		r.Header.Set("Access-Control-Request-Method", "POST")
		r.Header.Set("Access-Control-Request-Headers", tc.fields)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatal(tc.fields, w.Code)
		}
	}
	r := browserTestRequest("POST", BrowserOwnerGrantPath, browserTestOrigin, "")
	r.Header.Set(ownerOperationHeader, "getCurrentCaptainStanding")
	r.Header.Set("X-Session-Context", "customer:a:12345678-1234-4234-8234-123456789abc")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("Customer origin admitted Captain standing purpose", w.Code)
	}
}

func TestOperatorBrowserTransportExactOriginAndPartition(t *testing.T) {
	owner := &PostgresReader{}
	passkey := &OperatorPasskeyAuth{owner: owner, rpID: "localhost", initialRootOrigin: localOperatorOrigin}
	phone := &customerPhoneHandler{owner: owner, browserOrigins: map[string]struct{}{browserTestOrigin: {}}}
	h, err := NewBrowserSessionHandler(phone, nil, passkey, browserTestOwner, false, BrowserOperatorEnrollment{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, origin, site, path, method, fields string
		status                                   int
	}{
		{"operator guest", localOperatorOrigin, "cross-site", BrowserSessionPath, "GET", "", 200},
		{"permission review preflight", localOperatorOrigin, "cross-site", "/v1/browser/operators/operator-a/permissions", "GET", "x-bthwani-session,x-session-context", 204},
		{"permission write preflight", localOperatorOrigin, "cross-site", "/v1/browser/operators/operator-a/permissions/finance", "PATCH", "x-bthwani-session,x-session-context,content-type", 204},
		{"permission write missing context", localOperatorOrigin, "cross-site", "/v1/browser/operators/operator-a/permissions/finance", "PATCH", "x-bthwani-session,content-type", 403},
		{"permission write wrong role", browserTestOrigin, "same-site", "/v1/browser/operators/operator-a/permissions/finance", "PATCH", "x-bthwani-session,x-session-context,content-type", 403},
		{"unknown permission", localOperatorOrigin, "cross-site", "/v1/browser/operators/operator-a/permissions/admin", "PATCH", "x-bthwani-session,x-session-context,content-type", 403},
		{"operator access preflight", localOperatorOrigin, "cross-site", BrowserOperatorAccessPath, "GET", "x-bthwani-session,x-session-context", 204},
		{"operator access missing family preflight", localOperatorOrigin, "cross-site", BrowserOperatorAccessPath, "GET", "x-bthwani-session", 403},
		{"operator access missing family", localOperatorOrigin, "cross-site", BrowserOperatorAccessPath, "GET", "", 400},
		{"customer access denied", browserTestOrigin, "same-site", BrowserOperatorAccessPath, "GET", "", 403},
		{"operator preflight", localOperatorOrigin, "cross-site", BrowserPasskeyOptionsPath, "POST", "x-bthwani-session", 204},
		{"operator proof preflight", localOperatorOrigin, "cross-site", BrowserPasskeyFinishPath, "POST", "x-bthwani-session,content-type", 204},
		{"missing proof content type", localOperatorOrigin, "cross-site", BrowserPasskeyFinishPath, "POST", "x-bthwani-session", 403},
		{"wrong operator metadata", localOperatorOrigin, "same-site", BrowserSessionPath, "GET", "", 403},
		{"foreign localhost port", "http://localhost:13001", "cross-site", BrowserSessionPath, "GET", "", 403},
		{"foreign operator alias", "http://operator.bthwani.localhost:13000", "same-site", BrowserSessionPath, "GET", "", 403},
		{"phone proof for operator", localOperatorOrigin, "cross-site", BrowserPhoneVerifyPath, "POST", "x-bthwani-session,content-type", 403},
		{"passkey for customer", browserTestOrigin, "same-site", BrowserPasskeyOptionsPath, "POST", "x-bthwani-session", 403},
		{"cross-site customer", browserTestOrigin, "cross-site", BrowserSessionPath, "GET", "", 403},
		{"native header for operator", localOperatorOrigin, "cross-site", BrowserPasskeyOptionsPath, "POST", "x-bthwani-session,authorization", 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := browserTestRequest(tc.method, tc.path, tc.origin, "")
			r.Header.Set("Sec-Fetch-Site", tc.site)
			if tc.fields != "" {
				r.Method = "OPTIONS"
				r.Header.Del("X-Bthwani-Session")
				r.Header.Set("Access-Control-Request-Method", tc.method)
				r.Header.Set("Access-Control-Request-Headers", tc.fields)
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("status %d want %d", w.Code, tc.status)
			}
			if tc.status == 403 && w.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Fatal("foreign origin admitted")
			}
			if tc.status == 204 && (w.Header().Get("Access-Control-Allow-Origin") != tc.origin || w.Header().Get("Access-Control-Allow-Credentials") != "true") {
				t.Fatal("exact origin preflight missing")
			}
		})
	}
	if _, err := NewBrowserSessionHandler(phone, nil, &OperatorPasskeyAuth{owner: &PostgresReader{}, rpID: "localhost", initialRootOrigin: localOperatorOrigin}, browserTestOwner, false, BrowserOperatorEnrollment{}); err == nil {
		t.Fatal("competing Identity writer admitted")
	}
	scope, err := newBrowserSessionScope(localOperatorOrigin, browserTestOwner, "operator")
	if err != nil {
		t.Fatal(err)
	}
	token, _, err := mintSessionToken(&scope, browserAccessPurpose)
	if err != nil {
		t.Fatal(err)
	}
	for _, rotation := range []PersistentRotation{{FamilyID: "01234567-89ab-4def-8123-456789abcdef", AccessToken: token,
		SessionExpiresAt: time.Now().Add(time.Minute), RefreshToken: token, RefreshExpiresAt: time.Now().Add(time.Hour)}, {}} {
		w := httptest.NewRecorder()
		scope.setCookies(w, rotation)
		cookies := w.Result().Cookies()
		if len(cookies) != 2 {
			t.Fatal("cookie pair missing")
		}
		for _, c := range cookies {
			if !c.Partitioned || !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteNoneMode || c.Domain != "" || c.Path != "/" || (rotation.AccessToken == "" && c.MaxAge >= 0) {
				t.Fatal("unsafe Operator cookie or deletion")
			}
		}
	}
	id := bytes.Repeat([]byte{7}, 32)
	if bytes.Equal(operatorCeremonyKey(id, &scope), operatorCeremonyKey(id, nil)) {
		t.Fatal("native and browser ceremony crossed")
	}
}

func TestBrowserOperatorEnrollmentTransport(t *testing.T) {
	owner := &PostgresReader{}
	passkey := &OperatorPasskeyAuth{owner: owner, rpID: "localhost", initialRootOrigin: localOperatorOrigin}
	phone := &customerPhoneHandler{owner: owner, browserOrigins: map[string]struct{}{browserTestOrigin: {}}}
	for _, enabled := range []bool{false, true} {
		h, err := NewBrowserSessionHandler(phone, nil, passkey, browserTestOwner, false, BrowserOperatorEnrollment{Bootstrap: enabled, Recovery: enabled})
		if err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{BrowserBootstrapOptionsPath, BrowserBootstrapFinishPath, BrowserRecoveryOptionsPath, BrowserRecoveryFinishPath} {
			for _, tc := range []struct {
				origin, site, fields string
				status               int
			}{
				{localOperatorOrigin, "cross-site", "x-bthwani-session,content-type", 204},
				{localOperatorOrigin, "cross-site", "x-bthwani-session", 403},
				{browserTestOrigin, "same-site", "x-bthwani-session,content-type", 403},
				{"http://localhost:13001", "cross-site", "x-bthwani-session,content-type", 403},
			} {
				r := browserTestRequest("OPTIONS", path, tc.origin, "")
				r.Header.Set("Sec-Fetch-Site", tc.site)
				r.Header.Del("X-Bthwani-Session")
				r.Header.Set("Access-Control-Request-Method", "POST")
				r.Header.Set("Access-Control-Request-Headers", tc.fields)
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != tc.status {
					t.Fatalf("%s: status %d want %d", path, w.Code, tc.status)
				}
				if tc.status == 403 && w.Header().Get("Access-Control-Allow-Origin") != "" {
					t.Fatal("foreign origin admitted")
				}
				if len(w.Result().Cookies()) != 0 {
					t.Fatal("preflight issued cookies")
				}
			}
			r := browserTestRequest("POST", path, localOperatorOrigin, "{}")
			r.Header.Set("Sec-Fetch-Site", "cross-site")
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != 503 || len(w.Result().Cookies()) != 0 {
				t.Fatalf("unavailable enrollment: %s status %d", path, w.Code)
			}
			if w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("cacheable enrollment reply")
			}
		}
	}
}

// The existing disposable owner is exercised through actual loopback HTTP.
// No application relay, browser cookie jar or retained credential is used.
type browserEnrollmentFixture struct {
	server *httptest.Server
	client *http.Client
}

func newBrowserEnrollmentFixture(t *testing.T, owner *OperatorPasskeyAuth, enrollment BrowserOperatorEnrollment) browserEnrollmentFixture {
	t.Helper()
	handler, err := NewBrowserSessionHandler(nil, nil, owner, browserTestOwner, false, enrollment)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return browserEnrollmentFixture{server, &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}}
}

func (f browserEnrollmentFixture) post(path, document string) (int, []byte, error) {
	r, err := http.NewRequest(http.MethodPost, f.server.URL+path, strings.NewReader(document))
	if err != nil {
		return 0, nil, err
	}
	r.Host = strings.TrimPrefix(browserTestOwner, "http://")
	r.Header.Set("Origin", localOperatorOrigin)
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	r.Header.Set("Sec-Fetch-Mode", "cors")
	r.Header.Set("Sec-Fetch-Dest", "empty")
	r.Header.Set("X-Bthwani-Session", "1")
	r.Header.Set("Content-Type", "application/json")
	w, err := f.client.Do(r)
	if err != nil {
		return 0, nil, err
	}
	defer w.Body.Close()
	body, err := io.ReadAll(io.LimitReader(w.Body, 65537))
	if err != nil || len(body) > 65536 || w.Header.Get("Cache-Control") != "no-store" ||
		w.Header.Get("Access-Control-Allow-Origin") != localOperatorOrigin ||
		w.Header.Get("Access-Control-Allow-Credentials") != "true" ||
		len(w.Header.Values("Set-Cookie")) != 0 || !admitsJSONMedia(w.Header.Values("Content-Type")) {
		return 0, nil, errors.New("unsafe enrollment HTTP receipt")
	}
	return w.StatusCode, body, nil
}

func enrollmentDocument(t *testing.T, proof, ceremony string, credential []byte) string {
	t.Helper()
	body := map[string]any{"proof": proof}
	if ceremony != "" {
		body["ceremonyId"] = ceremony
		body["credential"] = json.RawMessage(credential)
	}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal("invalid synthetic enrollment document")
	}
	return string(raw)
}
func exactEnrollmentReceipt(body []byte, name string) bool {
	var result map[string]bool
	return json.Unmarshal(body, &result) == nil && len(result) == 1 && result[name]
}
func exactEnrollmentFailure(body []byte, code string) bool {
	var result map[string]string
	return json.Unmarshal(body, &result) == nil && len(result) == 1 && result["error"] == code
}
func (f browserEnrollmentFixture) begin(t *testing.T, path, proof string) OperatorInitialRegistrationOptions {
	t.Helper()
	status, body, err := f.post(path, enrollmentDocument(t, proof, "", nil))
	var result OperatorInitialRegistrationOptions
	var envelope map[string]json.RawMessage
	if err != nil || status != http.StatusOK || json.Unmarshal(body, &result) != nil || result.Options == nil || len(result.CeremonyID) != 43 ||
		json.Unmarshal(body, &envelope) != nil || len(envelope) != 2 || envelope["ceremonyId"] == nil || envelope["options"] == nil {
		t.Fatalf("direct enrollment start failed: status=%d err=%v", status, err)
	}
	return result
}
func (f browserEnrollmentFixture) expect(t *testing.T, path, document string, want int, receipt string) {
	t.Helper()
	status, body, err := f.post(path, document)
	valid := exactEnrollmentFailure(body, receipt)
	if want == http.StatusOK || want == http.StatusCreated {
		valid = exactEnrollmentReceipt(body, receipt)
	}
	if err != nil || status != want || !valid {
		t.Fatalf("direct enrollment %s: status=%d want=%d err=%v", path, status, want, err)
	}
}
func noncanonicalEnrollmentValue(t *testing.T, value string) string {
	t.Helper()
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	if len(value) != 43 {
		t.Fatal("invalid synthetic proof length")
	}
	i := strings.IndexByte(alphabet, value[len(value)-1])
	if i < 0 || i%4 != 0 {
		t.Fatal("invalid synthetic proof encoding")
	}
	return value[:len(value)-1] + string(alphabet[i+1])
}
func (f browserEnrollmentFixture) rejectMalformed(t *testing.T, start, finish, proof string) {
	t.Helper()
	encoded, err := json.Marshal(proof)
	if err != nil {
		t.Fatal(err)
	}
	duplicate := "{\"proof\":\"forged\",\"proof\":" + string(encoded) + "}"
	f.expect(t, start, duplicate, http.StatusBadRequest, "INVALID_REQUEST")
	f.expect(t, start, enrollmentDocument(t, noncanonicalEnrollmentValue(t, proof), "", nil), http.StatusBadRequest, "INVALID_REQUEST")
	f.expect(t, start, "{\"proof\":"+string(encoded)+",\"actorId\":\"foreign\"}", http.StatusBadRequest, "INVALID_REQUEST")
	f.expect(t, finish, duplicate, http.StatusBadRequest, "INVALID_REQUEST")
	f.expect(t, finish, enrollmentDocument(t, proof, noncanonicalEnrollmentValue(t, proof), []byte("{}")), http.StatusBadRequest, "INVALID_REQUEST")
	f.expect(t, finish, enrollmentDocument(t, noncanonicalEnrollmentValue(t, proof), proof, []byte("{}")), http.StatusBadRequest, "INVALID_REQUEST")
}
