package session

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

func TestRefreshUseChronology(t *testing.T) {
	settled := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name     string
		consumed sql.NullTime
		now      time.Time
		want     refreshUse
	}{
		{"current", sql.NullTime{}, settled, refreshCurrent},
		{"regression", sql.NullTime{Time: settled, Valid: true}, settled.Add(-time.Nanosecond), refreshChronologyUncertain},
		{"same instant", sql.NullTime{Time: settled, Valid: true}, settled, refreshSettlement},
		{"within window", sql.NullTime{Time: settled, Valid: true}, settled.Add(time.Minute - time.Nanosecond), refreshSettlement},
		{"window boundary", sql.NullTime{Time: settled, Valid: true}, settled.Add(time.Minute), refreshReplay},
		{"late replay", sql.NullTime{Time: settled, Valid: true}, settled.Add(time.Minute + time.Nanosecond), refreshReplay},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifyRefreshUse(tc.consumed, tc.now); got != tc.want {
				t.Fatalf("refresh state=%d want=%d", got, tc.want)
			}
		})
	}
}

func TestPersistentIdentityPostgres(t *testing.T) {
	t.Run("browser-owner-family", testBrowserOwnerPostgres)
	db, ctx, schema, _ := freshIdentityFixture(t, identityRefreshFixture)
	owner, e := NewPostgresReader(db, schema)
	if e != nil {
		t.Fatal(e)
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, e := db.ExecContext(ctx, query, args...); e != nil {
			t.Fatal(e)
		}
	}
	issue := func(actor, role string) (string, [32]byte) {
		t.Helper()
		exec("INSERT INTO "+schema+".actors(id,status) VALUES($1,'ACTIVE')", actor)
		exec("INSERT INTO "+schema+".actor_roles(actor_id,role,status) VALUES($1,$2,'ACTIVE')", actor, role)
		raw := make([]byte, 32)
		if _, e := rand.Read(raw); e != nil {
			t.Fatal(e)
		}
		digest := sha256.Sum256(raw)
		exec("INSERT INTO "+schema+".auth_sessions(token_digest,actor_id,role,actor_version,role_version,expires_at) VALUES($1,$2,$3,1,1,clock_timestamp()+interval '30 minutes')", digest[:], actor, role)
		return base64.RawURLEncoding.EncodeToString(raw), digest
	}
	initialToken, initial := issue("persistent-customer", "customer")
	first, e := owner.StartPersistent(ctx, initial)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = owner.StartPersistent(ctx, initial); !errors.Is(e, ErrPersistenceExists) {
		t.Fatalf("duplicate first session: %v", e)
	}
	grantDigest, e := bearerDigest("Bearer " + first.RefreshToken)
	if e != nil {
		t.Fatal(e)
	}
	// Distinct valid families for the same actor/role remain independent.
	_, peerAccess := testToken(203)
	exec("INSERT INTO "+schema+".auth_sessions(token_digest,actor_id,role,actor_version,role_version,expires_at) VALUES($1,$2,$3,1,1,clock_timestamp()+interval '30 minutes')", peerAccess[:], "persistent-customer", "customer")
	_, e = owner.StartPersistent(ctx, peerAccess)
	if e != nil {
		t.Fatal(e)
	}
	var peerFamily string
	if e = db.QueryRowContext(ctx, "SELECT id::text FROM "+schema+".auth_session_families WHERE first_access_digest=$1", peerAccess[:]).Scan(&peerFamily); e != nil {
		t.Fatal(e)
	}
	foreignFamily := &SessionContext{ActorID: "persistent-customer", Role: "customer", FamilyID: peerFamily}
	if _, e = owner.RotatePersistent(ctx, grantDigest, foreignFamily); !errors.Is(e, ErrPersistentContextChanged) {
		t.Fatalf("same-actor foreign family rotation: %v", e)
	}
	if e = owner.EndPersistent(ctx, grantDigest, foreignFamily); !errors.Is(e, ErrPersistentContextChanged) {
		t.Fatalf("same-actor foreign family retirement: %v", e)
	}
	if _, e = owner.Lookup(ctx, initial); e != nil {
		t.Fatalf("foreign family retired initial access: %v", e)
	}
	if _, e = owner.Lookup(ctx, peerAccess); e != nil {
		t.Fatalf("foreign family retired peer access: %v", e)
	}
	var exactFamily string
	if e = db.QueryRowContext(ctx, "SELECT id::text FROM "+schema+".auth_session_families WHERE first_access_digest=$1", initial[:]).Scan(&exactFamily); e != nil {
		t.Fatal(e)
	}
	initialContext := &SessionContext{ActorID: "persistent-customer", Role: "customer", FamilyID: first.FamilyID}
	if first.FamilyID != exactFamily {
		t.Fatal("issued family differs from durable owner family")
	}
	for _, view := range []struct {
		values []string
		status int
		family string
	}{{nil, 200, ""}, {[]string{"persistent"}, 200, exactFamily},
		{[]string{"persistent", "persistent"}, 400, ""}, {[]string{"unknown"}, 400, ""}} {
		req := httptest.NewRequest(http.MethodGet, "/v1/sessions/current", nil)
		req.Header.Set("Authorization", "Bearer "+initialToken)
		for _, value := range view.values {
			req.Header.Add(nativeSessionViewHeader, value)
		}
		w := httptest.NewRecorder()
		NewHandler(NewVerifier(owner)).ServeHTTP(w, req)
		var reply currentIdentitySession
		if w.Code != view.status || json.Unmarshal(w.Body.Bytes(), &reply) != nil || reply.FamilyID != view.family {
			t.Fatalf("unexpected current-session representation for %v: status=%d", view.values, w.Code)
		}
	}
	// Context is a narrowing condition, not a credential-state observation.
	// A denied foreign credential must never settle the requested family.
	assertForeignContext := func(state string) {
		t.Helper()
		for _, constraint := range []string{
			"customer:persistent-customer:" + peerFamily,
			"customer:persistent-other:" + exactFamily,
			"merchant:persistent-customer:" + exactFamily,
		} {
			for _, method := range []string{http.MethodPost, http.MethodDelete} {
				req := httptest.NewRequest(method, PersistentRefreshPath, nil)
				req.Header.Set("Authorization", "Bearer "+first.RefreshToken)
				req.Header.Set("X-Session-Context", constraint)
				w := httptest.NewRecorder()
				NewPersistentSessionHandler(owner).ServeHTTP(w, req)
				if w.Code != http.StatusConflict || w.Body.String() != "{\"error\":\"SESSION_CONTEXT_CHANGED\"}\n" {
					t.Errorf("%s %s foreign context %s: status=%d body=%s", state, method, constraint, w.Code, w.Body.String())
				}
			}
		}
		if _, err := owner.Lookup(ctx, peerAccess); err != nil {
			t.Fatalf("%s foreign context changed independent family: %v", state, err)
		}
	}
	assertForeignContext("current")
	// A mismatched installed context must not consume the token, retire access,
	// or issue a replacement family credential. A valid rotation still succeeds.
	for _, expected := range []SessionContext{{ActorID: "persistent-other", Role: "customer", FamilyID: exactFamily}, {ActorID: "persistent-customer", Role: "merchant", FamilyID: exactFamily}} {
		if _, e = owner.RotatePersistent(ctx, grantDigest, &expected); !errors.Is(e, ErrPersistentContextChanged) {
			t.Fatalf("foreign rotation context admitted: %v", e)
		}
		if _, e = owner.Lookup(ctx, initial); e != nil {
			t.Fatalf("foreign rotation retired original access: %v", e)
		}
		var consumed int
		if e = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_refresh_tokens WHERE token_digest=$1 AND consumed_at IS NOT NULL", grantDigest[:]).Scan(&consumed); e != nil || consumed != 0 {
			t.Fatal("foreign rotation consumed the original refresh", e, consumed)
		}
	}
	rotated, e := owner.RotatePersistent(ctx, grantDigest, &SessionContext{ActorID: "persistent-customer", Role: "customer", FamilyID: exactFamily})
	if e != nil {
		t.Fatal(e)
	}
	if rotated.AccessToken == first.RefreshToken || rotated.RefreshToken == first.RefreshToken || rotated.AccessToken == rotated.RefreshToken {
		t.Fatal("secret was reused")
	}
	if rotated.SessionExpiresAt.Sub(time.Now()) > 16*time.Minute {
		t.Fatal("access token was not short lived")
	}
	oldLookupErr := func(d [32]byte) error { _, e := owner.Lookup(ctx, d); return e }
	if !errors.Is(oldLookupErr(initial), ErrUnauthorized) {
		t.Fatal("old access still works")
	}
	rotatedAccess, e := bearerDigest("Bearer " + rotated.AccessToken)
	if e != nil {
		t.Fatal(e)
	}
	if e = oldLookupErr(rotatedAccess); e != nil {
		t.Fatalf("new access denied: %v", e)
	}
	// Re-enrollment must reject the current access of an existing family,
	// not merely its original access. The database uniqueness safeguard is
	// not an owner availability error or authority to reset the deadline.
	var familyCount, refreshCount int
	var originalAbsolute time.Time
	if e = db.QueryRowContext(ctx, "SELECT absolute_expires_at FROM "+schema+".auth_session_families WHERE id=$1::uuid", exactFamily).Scan(&originalAbsolute); e != nil {
		t.Fatal(e)
	}
	req := httptest.NewRequest(http.MethodPost, PersistentStartPath, nil)
	req.Header.Set("Authorization", "Bearer "+rotated.AccessToken)
	w := httptest.NewRecorder()
	NewPersistentSessionHandler(owner).ServeHTTP(w, req)
	if w.Code != http.StatusConflict || w.Body.String() != "{\"error\":\"CONFLICT\"}\n" {
		t.Errorf("rotated access re-enrollment: status=%d body=%s", w.Code, w.Body.String())
	}
	var afterAbsolute time.Time
	if e = db.QueryRowContext(ctx, "SELECT absolute_expires_at FROM "+schema+".auth_session_families WHERE id=$1::uuid AND current_access_digest=$2 AND revoked_at IS NULL", exactFamily, rotatedAccess[:]).Scan(&afterAbsolute); e != nil || !afterAbsolute.Equal(originalAbsolute) {
		t.Fatal("re-enrollment changed the family or deadline", e)
	}
	if e = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_session_families WHERE actor_id=$1 AND role='customer'", "persistent-customer").Scan(&familyCount); e != nil || familyCount != 2 {
		t.Fatal("re-enrollment created an additional family", e, familyCount)
	}
	if e = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_refresh_tokens WHERE family_id=$1::uuid", exactFamily).Scan(&refreshCount); e != nil || refreshCount != 2 {
		t.Fatal("re-enrollment changed refresh history", e, refreshCount)
	}
	if e = oldLookupErr(peerAccess); e != nil {
		t.Fatalf("re-enrollment changed independent family: %v", e)
	}
	var consumedCount int
	if e = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_refresh_tokens WHERE token_digest=$1 AND consumed_at IS NOT NULL", grantDigest[:]).Scan(&consumedCount); e != nil || consumedCount != 1 {
		t.Fatal("rotation consumption not durable", e, consumedCount)
	}
	// A racing duplicate must be denied without destroying a successfully
	// rotated session. Once the bounded grace expires, replay is compromise.
	if _, e = owner.RotatePersistent(ctx, grantDigest, initialContext); !errors.Is(e, ErrRecentRefreshConflict) {
		t.Fatalf("racing duplicate unexpectedly accepted: %v", e)
	}
	if e = oldLookupErr(rotatedAccess); e != nil {
		t.Fatalf("duplicate cancelled the winner: %v", e)
	}
	assertForeignContext("recently consumed")
	// A regressed database clock is not evidence of confirmed replay or
	// authoritative denial. Exercise the real native HTTP owner for both
	// actions; the winning family and independent same-actor family survive.
	var settledAt time.Time
	if e = db.QueryRowContext(ctx, "SELECT consumed_at FROM "+schema+".auth_refresh_tokens WHERE token_digest=$1", grantDigest[:]).Scan(&settledAt); e != nil {
		t.Fatal(e)
	}
	exec("UPDATE "+schema+".auth_refresh_tokens SET consumed_at=clock_timestamp()+interval '2 minutes' WHERE token_digest=$1", grantDigest[:])
	assertForeignContext("uncertain chronology")
	for _, method := range []string{http.MethodDelete, http.MethodPost} {
		req := httptest.NewRequest(method, PersistentRefreshPath, nil)
		req.Header.Set("Authorization", "Bearer "+first.RefreshToken)
		req.Header.Set("X-Session-Context", "customer:persistent-customer:"+exactFamily)
		response := httptest.NewRecorder()
		NewPersistentSessionHandler(owner).ServeHTTP(response, req)
		if response.Code != http.StatusServiceUnavailable || response.Body.String() != "{\"error\":\"OWNER_UNAVAILABLE\"}\n" {
			t.Errorf("uncertain refresh chronology (%s): status=%d body=%s", method, response.Code, response.Body.String())
		}
		if e = oldLookupErr(rotatedAccess); e != nil {
			t.Fatalf("uncertain chronology retired winning access: %v", e)
		}
		if e = oldLookupErr(peerAccess); e != nil {
			t.Fatalf("uncertain chronology retired independent access: %v", e)
		}
	}
	exec("UPDATE "+schema+".auth_refresh_tokens SET consumed_at=$2 WHERE token_digest=$1", grantDigest[:], settledAt)
	if _, e = owner.RotatePersistent(ctx, grantDigest, initialContext); !errors.Is(e, ErrRecentRefreshConflict) {
		t.Fatalf("restored chronology did not retain duplicate semantics: %v", e)
	}
	// Age both fixture timestamps together so the database invariant
	// consumed_at >= issued_at remains intact while exercising late replay.
	exec("UPDATE "+schema+".auth_refresh_tokens SET issued_at=issued_at-interval '2 minutes', consumed_at=consumed_at-interval '2 minutes' WHERE token_digest=$1", grantDigest[:])
	assertForeignContext("late consumed")
	if e = owner.EndPersistent(ctx, grantDigest, initialContext); !errors.Is(e, ErrUnauthorized) {
		t.Fatalf("old consumed credential could sign out the active family: %v", e)
	}
	if e = oldLookupErr(rotatedAccess); e != nil {
		t.Fatalf("old consumed logout revoked a current session: %v", e)
	}
	if _, e = owner.RotatePersistent(ctx, grantDigest, &SessionContext{ActorID: "persistent-other", Role: "customer"}); !errors.Is(e, ErrPersistentContextChanged) {
		t.Fatalf("foreign replay context admitted: %v", e)
	}
	if e = oldLookupErr(rotatedAccess); e != nil {
		t.Fatalf("foreign replay retired the winning session: %v", e)
	}
	if _, e = owner.RotatePersistent(ctx, grantDigest, &SessionContext{ActorID: "persistent-customer", Role: "customer", FamilyID: exactFamily}); !errors.Is(e, ErrUnauthorized) {
		t.Fatalf("old replay accepted: %v", e)
	}
	if !errors.Is(oldLookupErr(rotatedAccess), ErrUnauthorized) {
		t.Fatal("old replay failed to revoke new access")
	}
	assertForeignContext("revoked family")
	// Expiry of an access credential must not prevent context-bound family
	// revocation, nor let a stale UI select a different actor or role.
	_, expiredAccess := issue("persistent-expired-customer", "customer")
	expiredGrant, e := owner.StartPersistent(ctx, expiredAccess)
	if e != nil {
		t.Fatal(e)
	}
	expiredRefresh, e := bearerDigest("Bearer " + expiredGrant.RefreshToken)
	if e != nil {
		t.Fatal(e)
	}
	exec("UPDATE "+schema+".auth_sessions SET issued_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE token_digest=$1", expiredAccess[:])
	if !errors.Is(oldLookupErr(expiredAccess), ErrUnauthorized) {
		t.Fatal("expired access still verified")
	}
	for _, expected := range []SessionContext{{ActorID: "persistent-other", Role: "customer", FamilyID: expiredGrant.FamilyID}, {ActorID: "persistent-expired-customer", Role: "merchant", FamilyID: expiredGrant.FamilyID}} {
		if e = owner.EndPersistent(ctx, expiredRefresh, &expected); !errors.Is(e, ErrPersistentContextChanged) {
			t.Fatalf("foreign context admitted: %v", e)
		}
	}
	var retired bool
	if e = db.QueryRowContext(ctx, "SELECT revoked_at IS NOT NULL FROM "+schema+".auth_session_families WHERE first_access_digest=$1", expiredAccess[:]).Scan(&retired); e != nil || retired {
		t.Fatalf("mismatch changed family: %v %v", retired, e)
	}
	expiredContext := &SessionContext{ActorID: "persistent-expired-customer", Role: "customer", FamilyID: expiredGrant.FamilyID}
	if e = owner.EndPersistent(ctx, expiredRefresh, expiredContext); e != nil {
		t.Fatal(e)
	}
	if _, e = owner.RotatePersistent(ctx, expiredRefresh, expiredContext); !errors.Is(e, ErrUnauthorized) {
		t.Fatal("revoked family rotated", e)
	}
	if e = db.QueryRowContext(ctx, "SELECT f.revoked_at IS NOT NULL AND s.revoked_at IS NOT NULL FROM "+schema+".auth_session_families f JOIN "+schema+".auth_sessions s ON s.token_digest=f.current_access_digest WHERE f.first_access_digest=$1", expiredAccess[:]).Scan(&retired); e != nil || !retired {
		t.Fatalf("family and access not durably revoked: %v %v", retired, e)
	}
	// Near the absolute family deadline a new access credential must not
	// outlive the family, even when its normal TTL is much longer.
	_, boundaryDigest := issue("persistent-boundary", "customer")
	boundaryGrant, e := owner.StartPersistent(ctx, boundaryDigest)
	if e != nil {
		t.Fatal(e)
	}
	boundaryRefresh, e := bearerDigest("Bearer " + boundaryGrant.RefreshToken)
	if e != nil {
		t.Fatal(e)
	}
	exec("UPDATE "+schema+".auth_session_families SET absolute_expires_at=clock_timestamp()+interval '2 minutes' WHERE first_access_digest=$1", boundaryDigest[:])
	boundary, e := owner.RotatePersistent(ctx, boundaryRefresh, &SessionContext{ActorID: "persistent-boundary", Role: "customer", FamilyID: boundaryGrant.FamilyID})
	if e != nil {
		t.Fatal(e)
	}
	if boundary.SessionExpiresAt.After(boundary.RefreshExpiresAt) {
		t.Fatal("rotated access outlives its absolute session-family deadline")
	}
	boundaryAccess, e := bearerDigest("Bearer " + boundary.AccessToken)
	if e != nil {
		t.Fatal(e)
	}
	var persistedExpiry, familyExpiry time.Time
	if e = db.QueryRowContext(ctx, "SELECT s.expires_at,f.absolute_expires_at FROM "+schema+".auth_sessions s JOIN "+schema+".auth_session_families f ON f.current_access_digest=s.token_digest WHERE s.token_digest=$1", boundaryAccess[:]).Scan(&persistedExpiry, &familyExpiry); e != nil || persistedExpiry.After(familyExpiry) || !persistedExpiry.Equal(boundary.SessionExpiresAt) {
		t.Fatalf("durable access expiry exceeds family boundary or differs from response: %v", e)
	}
	// Revoke a family through its refresh secret and independently read back access.
	_, operatorDigest := issue("persistent-operator", "operator")
	opGrant, e := owner.StartPersistent(ctx, operatorDigest)
	if e != nil {
		t.Fatal(e)
	}
	var operatorCreated, operatorIdle, operatorAbsolute time.Time
	if e = db.QueryRowContext(ctx, "SELECT created_at,idle_expires_at,absolute_expires_at FROM "+schema+".auth_session_families WHERE first_access_digest=$1", operatorDigest[:]).Scan(&operatorCreated, &operatorIdle, &operatorAbsolute); e != nil {
		t.Fatal(e)
	}
	if operatorIdle.Sub(operatorCreated) < 8*time.Hour || operatorIdle.Sub(operatorCreated) > 8*time.Hour+time.Second ||
		operatorAbsolute.Sub(operatorCreated) < 12*time.Hour || operatorAbsolute.Sub(operatorCreated) > 12*time.Hour+time.Second ||
		!opGrant.RefreshExpiresAt.Equal(operatorIdle) {
		t.Fatal("ordinary Operator lifetime changed")
	}
	opRefresh, e := bearerDigest("Bearer " + opGrant.RefreshToken)
	if e != nil {
		t.Fatal(e)
	}
	operatorContext := &SessionContext{ActorID: "persistent-operator", Role: "operator", FamilyID: opGrant.FamilyID}
	operatorRotated, e := owner.RotatePersistent(ctx, opRefresh, operatorContext)
	if e != nil {
		t.Fatal(e)
	}
	operatorCurrent, e := bearerDigest("Bearer " + operatorRotated.AccessToken)
	if e != nil {
		t.Fatal(e)
	}
	// Lost refresh responses can still be signed out using the recently consumed credential.
	if e = owner.EndPersistent(ctx, opRefresh, operatorContext); e != nil {
		t.Fatal(e)
	}
	if !errors.Is(oldLookupErr(operatorCurrent), ErrUnauthorized) {
		t.Fatal("explicit logout did not revoke current access")
	}
	// The immutable original-Operator marker, not a caller's role alone,
	// admits the isolated 24-hour family. Move fixture timestamps only,
	// never real credentials, to exercise renewal beyond the former limit.
	_, rootDigest := issue("persistent-original-operator", "operator")
	exec("INSERT INTO "+schema+".operator_bootstrap(singleton,actor_id,role) VALUES(true,$1,'operator')", "persistent-original-operator")
	rootGrant, e := owner.StartPersistent(ctx, rootDigest)
	if e != nil {
		t.Fatal(e)
	}
	var rootCreated, rootIdle, rootAbsolute time.Time
	if e = db.QueryRowContext(ctx, "SELECT created_at,idle_expires_at,absolute_expires_at FROM "+schema+".auth_session_families WHERE first_access_digest=$1", rootDigest[:]).Scan(&rootCreated, &rootIdle, &rootAbsolute); e != nil {
		t.Fatal(e)
	}
	if rootAbsolute.Sub(rootCreated) < 24*time.Hour || rootAbsolute.Sub(rootCreated) > 24*time.Hour+time.Second ||
		!rootGrant.RefreshExpiresAt.Equal(rootIdle) || rootIdle.After(rootAbsolute) || rootIdle.Sub(rootCreated) < 24*time.Hour {
		t.Fatal("original Operator did not receive the bounded 24-hour family")
	}
	exec("UPDATE "+schema+".auth_session_families SET created_at=created_at-interval '13 hours',idle_expires_at=idle_expires_at-interval '13 hours',absolute_expires_at=absolute_expires_at-interval '13 hours' WHERE first_access_digest=$1", rootDigest[:])
	exec("UPDATE "+schema+".auth_sessions SET issued_at=issued_at-interval '13 hours',expires_at=expires_at-interval '13 hours' WHERE token_digest=$1", rootDigest[:])
	rootRefresh, e := bearerDigest("Bearer " + rootGrant.RefreshToken)
	if e != nil {
		t.Fatal(e)
	}
	rootContext := &SessionContext{ActorID: "persistent-original-operator", Role: "operator", FamilyID: rootGrant.FamilyID}
	rootRotated, e := owner.RotatePersistent(ctx, rootRefresh, rootContext)
	if e != nil {
		t.Fatalf("original Operator renewal after former 12-hour limit failed: %v", e)
	}
	if !rootRotated.RefreshExpiresAt.Equal(rootAbsolute.Add(-13*time.Hour)) ||
		rootRotated.SessionExpiresAt.Sub(time.Now()) > 5*time.Minute || rootRotated.SessionExpiresAt.After(rootRotated.RefreshExpiresAt) {
		t.Fatal("rotation extended the absolute deadline or short access lifetime")
	}
	rootCurrent, e := bearerDigest("Bearer " + rootRotated.AccessToken)
	if e != nil || oldLookupErr(rootCurrent) != nil {
		t.Fatal("renewed original Operator access unavailable", e)
	}
	rootNext, e := bearerDigest("Bearer " + rootRotated.RefreshToken)
	if e != nil {
		t.Fatal(e)
	}
	exec("UPDATE "+schema+".auth_session_families SET idle_expires_at=clock_timestamp()-interval '1 second',absolute_expires_at=clock_timestamp()-interval '1 second' WHERE first_access_digest=$1", rootDigest[:])
	if _, e = owner.RotatePersistent(ctx, rootNext, rootContext); !errors.Is(e, ErrUnauthorized) {
		t.Fatalf("expired original Operator family renewed: %v", e)
	}
	if e = owner.EndPersistent(ctx, rootNext, rootContext); e != nil {
		t.Fatal(e)
	}
	if !errors.Is(oldLookupErr(rootCurrent), ErrUnauthorized) {
		t.Fatal("original Operator logout did not revoke current access")
	}

	// A role suspension or auth version change must block refresh, even if
	// the refresh secret itself has not expired.
	_, merchantDigest := issue("persistent-merchant", "merchant")
	merchantGrant, e := owner.StartPersistent(ctx, merchantDigest)
	if e != nil {
		t.Fatal(e)
	}
	exec("UPDATE " + schema + ".actor_roles SET status='SUSPENDED',version=version+1 WHERE actor_id='persistent-merchant'")
	merchantRefresh, e := bearerDigest("Bearer " + merchantGrant.RefreshToken)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = owner.RotatePersistent(ctx, merchantRefresh, &SessionContext{ActorID: "persistent-merchant", Role: "merchant", FamilyID: merchantGrant.FamilyID}); !errors.Is(e, ErrUnauthorized) {
		t.Fatalf("suspended actor renewed: %v", e)
	}
	// Concurrent refresh requests can issue at most one pair. The losing
	// request is rejected with conflict, without revoking the winning access.
	_, captainDigest := issue("persistent-captain", "captain")
	captainGrant, e := owner.StartPersistent(ctx, captainDigest)
	if e != nil {
		t.Fatal(e)
	}
	captainRefresh, e := bearerDigest("Bearer " + captainGrant.RefreshToken)
	if e != nil {
		t.Fatal(e)
	}
	var wg sync.WaitGroup
	successes := make(chan PersistentRotation, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			result, e := owner.RotatePersistent(ctx, captainRefresh, &SessionContext{ActorID: "persistent-captain", Role: "captain", FamilyID: captainGrant.FamilyID})
			if e == nil {
				successes <- result
			} else if !errors.Is(e, ErrRecentRefreshConflict) {
				t.Errorf("unexpected race error: %v", e)
			}
		}()
	}
	wg.Wait()
	close(successes)
	winnerCount := 0
	for result := range successes {
		winnerCount++
		dig, _ := bearerDigest("Bearer " + result.AccessToken)
		if e = oldLookupErr(dig); e != nil {
			t.Fatalf("concurrent loser revoked winning access: %v", e)
		}
	}
	if winnerCount != 1 {
		t.Fatalf("concurrent refresh issued %d credentials, want exactly one", winnerCount)
	}

	// A database clock correction can make previously issued access credentials
	// future-dated. A credential that cannot authorize a read must not block
	// its legitimate owner from retiring it or obtaining a new role session.
	for _, role := range []string{"merchant", "captain"} {
		t.Run("reentry-"+role, func(t *testing.T) {
			actor := "clock-reentry-" + role
			customer, customerDigest := issue(actor, "customer")
			exec("UPDATE "+schema+".actors SET verified_at=clock_timestamp()-interval '1 minute' WHERE id=$1", actor)
			standing := &captainStandingFixture{actor: actor, token: customer, approved: true}
			captain := NewCaptainAdmission(owner, standing)
			var admitted IssuedRoleSession
			var err error
			if role == "merchant" {
				admitted, err = owner.AdmitMerchant(ctx, customerDigest)
			} else {
				admitted, err = captain.Admit(ctx, "Bearer "+customer)
			}
			if err != nil {
				t.Fatal(err)
			}
			access, err := bearerDigest("Bearer " + admitted.AccessToken)
			if err != nil {
				t.Fatal(err)
			}
			family, err := owner.StartPersistent(ctx, access)
			if err != nil {
				t.Fatal(err)
			}
			refresh, err := bearerDigest("Bearer " + family.RefreshToken)
			if err != nil {
				t.Fatal(err)
			}
			exec("UPDATE "+schema+".auth_sessions SET issued_at=clock_timestamp()+interval '1 minute' WHERE token_digest=$1", access[:])
			if _, err = owner.Lookup(ctx, access); !errors.Is(err, ErrUnauthorized) {
				t.Fatalf("future access admitted: %v", err)
			}
			var replacement IssuedRoleSession
			if role == "merchant" {
				replacement, err = owner.ResumeMerchant(ctx, customerDigest)
			} else {
				replacement, err = captain.Resume(ctx, "Bearer "+customer)
			}
			if err != nil {
				t.Fatalf("role reentry failed with a future-dated credential: %v", err)
			}
			if p, err := NewVerifier(owner).Verify(ctx, "Bearer "+replacement.AccessToken); err != nil || p.ActorID != actor || p.Role != role {
				t.Fatalf("replacement incorrect: %+v %v", p, err)
			}
			// Ordinary re-entry is independent for both managed roles. A
			// valid refresh can recover its own future-dated access without
			// affecting the separately issued re-entry credential.
			renewed, err := owner.RotatePersistent(ctx, refresh, &SessionContext{ActorID: actor, Role: role, FamilyID: family.FamilyID})
			if err != nil {
				t.Fatalf("%s reentry blocked renewal of the existing family: %v", role, err)
			}
			for _, token := range []string{replacement.AccessToken, renewed.AccessToken} {
				if p, err := NewVerifier(owner).Verify(ctx, "Bearer "+token); err != nil || p.ActorID != actor || p.Role != role {
					t.Fatalf("independent session incorrect after renewal: %+v %v", p, err)
				}
			}
			if _, err = owner.Lookup(ctx, access); !errors.Is(err, ErrUnauthorized) {
				t.Fatalf("renewal revived the old credential: %v", err)
			}
			const expectedSessions, expectedFamilies = 2, 1
			if _, err = owner.Lookup(ctx, customerDigest); err != nil {
				t.Fatalf("unrelated Customer revoked: %v", err)
			}
			var live, liveFamilies int
			if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_sessions WHERE actor_id=$1 AND role=$2 AND revoked_at IS NULL", actor, role).Scan(&live); err != nil || live != expectedSessions {
				t.Fatalf("live access=%d %v", live, err)
			}
			if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_session_families WHERE actor_id=$1 AND role=$2 AND revoked_at IS NULL", actor, role).Scan(&liveFamilies); err != nil || liveFamilies != expectedFamilies {
				t.Fatalf("live families=%d %v", liveFamilies, err)
			}
		})
	}
	for _, action := range []string{"rotate", "end", "replay"} {
		t.Run("future-access-"+action, func(t *testing.T) {
			actor := "clock-family-" + action
			_, access := issue(actor, "customer")
			family, err := owner.StartPersistent(ctx, access)
			if err != nil {
				t.Fatal(err)
			}
			refresh, err := bearerDigest("Bearer " + family.RefreshToken)
			if err != nil {
				t.Fatal(err)
			}
			familyContext := &SessionContext{ActorID: actor, Role: "customer", FamilyID: family.FamilyID}
			if action == "replay" {
				first, err := owner.RotatePersistent(ctx, refresh, familyContext)
				if err != nil {
					t.Fatal(err)
				}
				access, err = bearerDigest("Bearer " + first.AccessToken)
				if err != nil {
					t.Fatal(err)
				}
				exec("UPDATE "+schema+".auth_refresh_tokens SET issued_at=issued_at-interval '2 minutes',consumed_at=consumed_at-interval '2 minutes' WHERE token_digest=$1", refresh[:])
			}
			exec("UPDATE "+schema+".auth_sessions SET issued_at=clock_timestamp()+interval '1 minute' WHERE token_digest=$1", access[:])
			switch action {
			case "rotate":
				next, err := owner.RotatePersistent(ctx, refresh, familyContext)
				if err != nil {
					t.Fatalf("valid refresh cannot retire future access: %v", err)
				}
				if _, err = NewVerifier(owner).Verify(ctx, "Bearer "+next.AccessToken); err != nil {
					t.Fatalf("replacement access denied: %v", err)
				}
			case "end":
				if err = owner.EndPersistent(ctx, refresh, familyContext); err != nil {
					t.Fatalf("logout cannot retire future access: %v", err)
				}
			case "replay":
				if _, err = owner.RotatePersistent(ctx, refresh, familyContext); !errors.Is(err, ErrUnauthorized) {
					t.Fatalf("confirmed replay cannot retire future access: %v", err)
				}
			}
			var retired bool
			if err = db.QueryRowContext(ctx, "SELECT revoked_at IS NOT NULL AND revoked_at>=issued_at FROM "+schema+".auth_sessions WHERE token_digest=$1", access[:]).Scan(&retired); err != nil || !retired {
				t.Fatalf("old access not durably retired: %v %v", retired, err)
			}
		})
	}

	t.Run("rotation-reentry-lock-order", func(t *testing.T) {
		actor := "reentry-refresh-race"
		_, customer := issue(actor, "customer")
		exec("UPDATE "+schema+".actors SET verified_at=clock_timestamp()-interval '1 minute' WHERE id=$1", actor)
		old, err := owner.AdmitMerchant(ctx, customer)
		if err != nil {
			t.Fatal(err)
		}
		access, err := bearerDigest("Bearer " + old.AccessToken)
		if err != nil {
			t.Fatal(err)
		}
		grant, err := owner.StartPersistent(ctx, access)
		if err != nil {
			t.Fatal(err)
		}
		refresh, err := bearerDigest("Bearer " + grant.RefreshToken)
		if err != nil {
			t.Fatal(err)
		}
		// Hold the real family row, forcing the competing owner rotation
		// and reentry to reach their lock-order boundary before releasing it.
		raceCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		gate, err := db.BeginTx(raceCtx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer gate.Rollback()
		var family string
		if err = gate.QueryRowContext(raceCtx, "SELECT id::text FROM "+schema+".auth_session_families WHERE first_access_digest=$1 FOR UPDATE", access[:]).Scan(&family); err != nil {
			t.Fatal(err)
		}
		familyContext := &SessionContext{ActorID: actor, Role: "merchant", FamilyID: grant.FamilyID}
		var group sync.WaitGroup
		defer func() { _ = gate.Rollback(); cancel(); group.Wait() }()
		type rotationResult struct {
			value PersistentRotation
			err   error
		}
		type resumeResult struct {
			value IssuedRoleSession
			err   error
		}
		rotations := make(chan rotationResult, 1)
		resumes := make(chan resumeResult, 1)
		waitBlocked := func(want int) {
			t.Helper()
			for {
				var blocked int
				if err := db.QueryRowContext(raceCtx, "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND cardinality(pg_blocking_pids(pid))>0").Scan(&blocked); err != nil {
					t.Fatal(err)
				}
				if blocked >= want {
					return
				}
				select {
				case <-raceCtx.Done():
					t.Fatal("owner lock wait not observed")
				case <-time.After(10 * time.Millisecond):
				}
			}
		}
		group.Add(1)
		go func() {
			defer group.Done()
			v, e := owner.RotatePersistent(raceCtx, refresh, familyContext)
			rotations <- rotationResult{v, e}
		}()
		waitBlocked(1)
		group.Add(1)
		go func() {
			defer group.Done()
			v, e := owner.ResumeMerchant(raceCtx, customer)
			resumes <- resumeResult{v, e}
		}()
		waitBlocked(2)
		if err = gate.Commit(); err != nil {
			t.Fatal(err)
		}
		rotation, reentry := <-rotations, <-resumes
		if rotation.err != nil {
			t.Errorf("concurrent refresh failed after lock gate: %v", rotation.err)
		}
		if reentry.err != nil {
			t.Fatalf("concurrent reentry failed after lock gate: %v", reentry.err)
		}
		if rotation.err == nil {
			if _, err = NewVerifier(owner).Verify(ctx, "Bearer "+rotation.value.AccessToken); err != nil {
				t.Errorf("reentry invalidated the other device's refreshed access: %v", err)
			}
			d, err := bearerDigest("Bearer " + rotation.value.RefreshToken)
			if err != nil {
				t.Fatal(err)
			}
			if err = owner.EndPersistent(ctx, d, familyContext); err != nil {
				t.Errorf("could not end the refreshed device session: %v", err)
			}
			if _, err = owner.RotatePersistent(ctx, d, familyContext); !errors.Is(err, ErrUnauthorized) {
				t.Errorf("logged-out device family remained usable: %v", err)
			}
		}
		if _, err = NewVerifier(owner).Verify(ctx, "Bearer "+reentry.value.AccessToken); err != nil {
			t.Fatal(err)
		}
		var live int
		if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_sessions WHERE actor_id=$1 AND role='merchant' AND revoked_at IS NULL", actor).Scan(&live); err != nil || live != 1 {
			t.Fatalf("reentry leaves %d live access rows: %v", live, err)
		}
	})
}
