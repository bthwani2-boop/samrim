package session

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// Runs only inside session-02's disposable Docker --network none PostgreSQL.
// It proves the Identity owner writer and HTTP handler, not Operator Passkey.
func TestOperatorPermissionManagementRealPostgresAndHTTP(t *testing.T) {
	if os.Getenv("BTHWANI_OPERATOR_ADMIN_TEST") != "true" {
		t.Skip("NOT_RUN: explicit disposable Operator owner DB test")
	}
	db, ctx, schema, dsn := freshIdentityFixture(t, identityOperatorAdminFixture)
	db.SetMaxOpenConns(14)
	reader, err := NewPostgresReader(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	actors := schema + ".actors"
	roles := schema + ".actor_roles"
	sessions := schema + ".auth_sessions"
	permissions := schema + ".operator_permissions"
	commands := schema + ".operator_permission_commands"
	original := "operator-original-s02"
	target := "operator-target-s02"
	outsider := "operator-outsider-s02"
	independentTarget := "operator-other-s02"
	for _, actor := range []string{original, target, outsider, independentTarget} {
		if _, err = db.ExecContext(ctx, "INSERT INTO "+actors+
			" (id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp()-interval '1 hour')", actor); err != nil {
			t.Fatal(err)
		}
		if _, err = db.ExecContext(ctx, "INSERT INTO "+roles+
			" (actor_id,role,status) VALUES($1,'operator','ACTIVE')", actor); err != nil {
			t.Fatal(err)
		}
	}
	// This is an isolated test fixture; no production bootstrap, enrollment,
	// protected original-actor identity, or recovery credential is created.
	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+
		".operator_bootstrap(singleton,actor_id,role) VALUES(true,$1,'operator')", original); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+permissions+
		"(actor_id,role,permission,state) VALUES($1,'operator','finance','ACTIVE'),($1,'operator','platform_policies','ACTIVE')", outsider); err != nil {
		t.Fatal(err)
	}

	makeBearer := func(actor string, roleVersion int64) string {
		t.Helper()
		raw := make([]byte, 32)
		if _, e := rand.Read(raw); e != nil {
			t.Fatal(e)
		}
		digest := sha256.Sum256(raw)
		_, e := db.ExecContext(ctx, "INSERT INTO "+sessions+
			"(token_digest,actor_id,role,actor_version,role_version,issued_at,expires_at) "+
			"VALUES($1,$2,'operator',1,$3,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '20 minutes')",
			digest[:], actor, roleVersion)
		if e != nil {
			t.Fatal(e)
		}
		return base64.RawURLEncoding.EncodeToString(raw)
	}
	rootBearer := makeBearer(original, 1)
	targetBearer := makeBearer(target, 1)
	outsideBearer := makeBearer(outsider, 1)
	otherBearer := makeBearer(independentTarget, 1)

	routes := http.NewServeMux()
	routes.Handle("GET /v1/operators/me/permissions/{permission}", NewHandler(NewVerifier(reader)))
	routes.Handle("GET /v1/operators/me/permission-sets/{permissions}", NewHandler(NewVerifier(reader)))
	routes.Handle("GET /v1/operators/{actorId}/permissions", NewOperatorPermissionReviewHandler(reader, true))
	routes.Handle("PATCH /v1/operators/{actorId}/permissions/{permission}", NewOperatorPermissionManagementHandler(reader))
	srv := httptest.NewServer(routes)
	defer srv.Close()
	client := &http.Client{Timeout: 5 * time.Second}
	path := "/v1/operators/" + target + "/permissions/operations"
	review := func(base, bearer, actor string, want int) []OperatorPermissionRevision {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet,
			base+"/v1/operators/"+actor+"/permissions", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+bearer)
		response, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		if response.StatusCode != want || response.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("review status=%d want=%d cache=%s", response.StatusCode, want, response.Header.Get("Cache-Control"))
		}
		if want != 200 {
			return nil
		}
		var result OperatorPermissionReview
		if err := json.NewDecoder(io.LimitReader(response.Body, 2048)).Decode(&result); err != nil {
			t.Fatal(err)
		}
		if result.TargetActorID != actor || result.Permissions == nil {
			t.Fatalf("wrong or incomplete Operator permission review: %+v", result)
		}
		return result.Permissions
	}
	selfOnlyRoutes := http.NewServeMux()
	selfOnlyRoutes.Handle("GET /v1/operators/{actorId}/permissions", NewOperatorPermissionReviewHandler(reader, false))
	selfOnly := httptest.NewServer(selfOnlyRoutes)
	defer selfOnly.Close()
	review(selfOnly.URL, rootBearer, original, 200)
	review(selfOnly.URL, rootBearer, target, 403)
	review(selfOnly.URL, rootBearer, "unknown-operator", 403)
	review(selfOnly.URL, outsideBearer, outsider, 403)
	review(selfOnly.URL, "invalid", original, 401)

	review(srv.URL, outsideBearer, target, 403)
	review(srv.URL, outsideBearer, "unknown-operator", 403)
	review(srv.URL, rootBearer, "unknown-operator", 404)
	review(srv.URL, rootBearer, original, 200)
	if got := review(srv.URL, rootBearer, target, 200); len(got) != 0 {
		t.Fatalf("unassigned scopes must have no revision: %+v", got)
	}
	call := func(bearer string, command OperatorPermissionCommand, want int) OperatorPermissionResult {
		t.Helper()
		raw, e := json.Marshal(struct {
			State           string `json:"state"`
			ExpectedVersion int64  `json:"expectedVersion"`
			OperationID     string `json:"operationId"`
			Reason          string `json:"reason"`
		}{command.State, command.ExpectedVersion, command.OperationID, command.Reason})
		if e != nil {
			t.Fatal(e)
		}
		req, e := http.NewRequestWithContext(ctx, http.MethodPatch, srv.URL+path, strings.NewReader(string(raw)))
		if e != nil {
			t.Fatal(e)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("X-Actor-ID", original) // client spoofing never grants original-actor authority
		req.Header.Set("X-Role", "operator")
		response, e := client.Do(req)
		if e != nil {
			t.Fatal(e)
		}
		defer response.Body.Close()
		if response.StatusCode != want {
			t.Fatalf("HTTP status=%d want=%d (error details intentionally hidden)", response.StatusCode, want)
		}
		if response.Header.Get("Cache-Control") != "no-store" {
			t.Fatal("permission admin HTTP is cacheable")
		}
		if want != 200 {
			return OperatorPermissionResult{}
		}
		var result OperatorPermissionResult
		if e = json.NewDecoder(io.LimitReader(response.Body, 2048)).Decode(&result); e != nil {
			t.Fatal(e)
		}
		return result
	}
	command := OperatorPermissionCommand{
		TargetActorID: target, Permission: "operations", State: "ACTIVE", ExpectedVersion: 0,
		OperationID: "operator-s02-grant-a", Reason: "Owner-reviewed synthetic operations grant",
	}
	call(outsideBearer, command, 403) // finance+platform_policies NEVER delegate admin rights
	call(targetBearer, command, 403)
	call(rootBearer[:len(rootBearer)-1]+"_", command, 401)
	var before int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+commands).Scan(&before); err != nil || before != 0 {
		t.Fatalf("forbidden command wrote audit count=%d err=%v", before, err)
	}
	result := call(rootBearer, command, 200)
	if result.State != "ACTIVE" || result.Version != 1 || result.TargetActorID != target {
		t.Fatalf("owner grant mismatch: %+v", result)
	}
	if got := review(srv.URL, rootBearer, target, 200); len(got) != 1 || got[0] != (OperatorPermissionRevision{"operations", "ACTIVE", 1}) {
		t.Fatalf("read after grant did not match the durable owner version: %+v", got)
	}
	review(srv.URL, targetBearer, original, 401)
	if _, err = NewVerifier(reader).Verify(ctx, "Bearer "+targetBearer); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("target stale Operator bearer not revoked after grant: %v", err)
	}
	newTargetBearer := makeBearer(target, 2)
	if _, err = NewVerifier(reader).VerifyPermission(ctx, "Bearer "+newTargetBearer, "operations"); err != nil {
		t.Fatalf("effective permission not current after verified grant: %v", err)
	}
	repeat := call(rootBearer, command, 200)
	if repeat != result {
		t.Fatal("idempotent replay changed result")
	}
	// An acknowledged grant remains replay-readable after the target later
	// loses standing; new permission mutations must still fail closed.
	if _, err = db.ExecContext(ctx, "UPDATE "+actors+" SET status='SUSPENDED' WHERE id=$1", target); err != nil {
		t.Fatal(err)
	}
	suspendedRepeat := call(rootBearer, command, 200)
	if suspendedRepeat != result {
		t.Fatal("suspended target changed a recorded operation's historical reply")
	}
	review(srv.URL, rootBearer, target, 404)
	blocked := command
	blocked.OperationID = "operator-s02-blocked-suspended"
	blocked.State = "REVOKED"
	blocked.ExpectedVersion = 1
	call(rootBearer, blocked, 404)
	if _, err = db.ExecContext(ctx, "UPDATE "+actors+" SET status='ACTIVE' WHERE id=$1", target); err != nil {
		t.Fatal(err)
	}
	conflicting := command
	conflicting.State = "REVOKED"
	call(rootBearer, conflicting, 409) // operationId reused with conflicting input
	stale := command
	stale.OperationID = "operator-s02-stale-b"
	call(rootBearer, stale, 409) // already granted with obsolete expected version
	var auditBefore int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+commands).Scan(&auditBefore); err != nil || auditBefore != 1 {
		t.Fatalf("one confirmed grant must have exactly one audit: %d %v", auditBefore, err)
	}

	// Distinct operation IDs contending against the same expected version:
	// exactly one writer succeeds; no duplicate grant/role invalidation.
	const contenders = 10
	statuses := make(chan int, contenders)
	var wg sync.WaitGroup
	for i := 0; i < contenders; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			cmd := command
			cmd.State = "REVOKED"
			cmd.ExpectedVersion = 1
			cmd.OperationID = fmt.Sprintf("operator-s02-concurrent-%d", index)
			payload, _ := json.Marshal(map[string]any{
				"state": cmd.State, "expectedVersion": cmd.ExpectedVersion,
				"operationId": cmd.OperationID, "reason": cmd.Reason,
			})
			req, e := http.NewRequestWithContext(ctx, http.MethodPatch, srv.URL+path, strings.NewReader(string(payload)))
			if e != nil {
				statuses <- 0
				return
			}
			req.Header.Set("Authorization", "Bearer "+rootBearer)
			req.Header.Set("Content-Type", "application/json")
			resp, e := client.Do(req)
			if e != nil {
				statuses <- 0
				return
			}
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			statuses <- resp.StatusCode
		}(i)
	}
	wg.Wait()
	close(statuses)
	successes, conflicts := 0, 0
	for status := range statuses {
		switch status {
		case 200:
			successes++
		case 409:
			conflicts++
		default:
			t.Fatalf("concurrent authorization unexpected HTTP %d", status)
		}
	}
	if successes != 1 || conflicts != contenders-1 {
		t.Fatalf("concurrent permissions expected one writer: wins=%d conflicts=%d", successes, conflicts)
	}
	if got := review(srv.URL, rootBearer, target, 200); len(got) != 1 || got[0] != (OperatorPermissionRevision{"operations", "REVOKED", 2}) {
		t.Fatalf("read after concurrent revoke did not match the durable owner version: %+v", got)
	}
	if _, err = NewVerifier(reader).Verify(ctx, "Bearer "+newTargetBearer); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("target bearer survived grant revocation: %v", err)
	}
	finalBearer := makeBearer(target, 3)
	if _, err = NewVerifier(reader).VerifyPermission(ctx, "Bearer "+finalBearer, "operations"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("revoked Operator scope remains usable: %v", err)
	}
	if _, err = NewVerifier(reader).Verify(ctx, "Bearer "+otherBearer); err != nil {
		t.Fatalf("other Operator session changed: %v", err)
	}
	// Fail closed when original root actor is suspended, even with an
	// unexpired opaque bearer and otherwise valid request shape.
	if _, err = db.ExecContext(ctx, "UPDATE "+actors+" SET status='SUSPENDED' WHERE id=$1", original); err != nil {
		t.Fatal(err)
	}
	again := command
	again.OperationID = "operator-s02-deny-suspended"
	again.ExpectedVersion = 2
	call(rootBearer, again, 403)
	review(srv.URL, rootBearer, target, 401)
	review(selfOnly.URL, rootBearer, original, 401)

	verifyDB, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer verifyDB.Close()
	var state string
	var version, roleVersion int64
	if err = verifyDB.QueryRowContext(ctx, "SELECT state,version FROM "+permissions+
		" WHERE actor_id=$1 AND permission='operations'", target).Scan(&state, &version); err != nil || state != "REVOKED" || version != 2 {
		t.Fatalf("DB owner grant final state=%s version=%d err=%v", state, version, err)
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT version FROM "+roles+
		" WHERE actor_id=$1 AND role='operator'", target).Scan(&roleVersion); err != nil || roleVersion != 3 {
		t.Fatalf("target role version=%d err=%v", roleVersion, err)
	}
	var auditCount int
	if err = verifyDB.QueryRowContext(ctx, "SELECT count(*) FROM "+commands).Scan(&auditCount); err != nil || auditCount != 2 {
		t.Fatalf("audit not exactly grant+revoke: count=%d err=%v", auditCount, err)
	}
	t.Logf("PASS two synthetic Operator principals; original-only admin; one concurrent writer; revocation; independent owner PostgreSQL readback version=%d audit=%d", version, auditCount)
	// Use a separate synthetic target and the real owner HTTP path to prove
	// the final representable transition, exact replay, refusal and persistence.
	if _, err = db.ExecContext(ctx, "UPDATE "+actors+" SET status='ACTIVE' WHERE id=$1", original); err != nil {
		t.Fatal(err)
	}
	const terminal = int64(9007199254740991)
	if _, err = db.ExecContext(ctx, "INSERT INTO "+permissions+
		"(actor_id,role,permission,state,version) VALUES($1,'operator','finance','ACTIVE',$2)", independentTarget, terminal-1); err != nil {
		t.Fatal(err)
	}
	path = "/v1/operators/" + independentTarget + "/permissions/finance"
	last := OperatorPermissionCommand{
		TargetActorID: independentTarget, Permission: "finance", State: "REVOKED", ExpectedVersion: terminal - 1,
		OperationID: "operator-s02-terminal", Reason: "Synthetic terminal revision transition",
	}
	final := call(rootBearer, last, 200)
	if final.Version != terminal || final.State != "REVOKED" || final.TargetActorID != independentTarget || call(rootBearer, last, 200) != final {
		t.Fatalf("terminal receipt or replay differs: %+v", final)
	}
	if got := review(srv.URL, rootBearer, independentTarget, 200); len(got) != 1 || got[0] != (OperatorPermissionRevision{"finance", "REVOKED", terminal}) {
		t.Fatalf("terminal owner readback differs: %+v", got)
	}
	for _, invalid := range []int64{terminal, terminal + 1, 9223372036854775807} {
		next := last
		next.State = "ACTIVE"
		next.ExpectedVersion = invalid
		next.OperationID = "operator-s02-terminal-denial"
		call(rootBearer, next, 400)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+permissions+" SET version=$1 WHERE actor_id=$2 AND permission='finance'", terminal+1, independentTarget); err == nil {
		t.Fatal("fresh SQL permission domain accepted an unsafe revision")
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+commands+"(operation_id,admin_actor_id,target_actor_id,permission,state,expected_version,reason,result_version,previous_state) VALUES('operator-s02-unsafe-sql',$1,$2,'finance','ACTIVE',$3,'Synthetic unsafe revision',$4,'REVOKED')", original, independentTarget, terminal, terminal+1); err == nil {
		t.Fatal("fresh SQL audit domain accepted an unsafe transition")
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT state,version FROM "+permissions+" WHERE actor_id=$1 AND permission='finance'", independentTarget).Scan(&state, &version); err != nil || state != "REVOKED" || version != terminal {
		t.Fatalf("terminal rejection altered owner state: %s %d %v", state, version, err)
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT version FROM "+roles+" WHERE actor_id=$1 AND role='operator'", independentTarget).Scan(&roleVersion); err != nil || roleVersion != 2 {
		t.Fatalf("terminal replay or rejection changed role revision: %d %v", roleVersion, err)
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT count(*) FROM "+commands+" WHERE target_actor_id=$1", independentTarget).Scan(&auditCount); err != nil || auditCount != 1 {
		t.Fatalf("terminal transition did not retain exactly one audit: %d %v", auditCount, err)
	}

	// A revoked scope at the penultimate revision must never become an
	// irreversible active grant, through HTTP or direct SQL admission.
	if _, err = db.ExecContext(ctx, "INSERT INTO "+permissions+
		"(actor_id,role,permission,state,version) VALUES($1,'operator','hr','REVOKED',$2)", independentTarget, terminal-1); err != nil {
		t.Fatal(err)
	}
	path = "/v1/operators/" + independentTarget + "/permissions/hr"
	terminalGrantDenied := OperatorPermissionCommand{TargetActorID: independentTarget, Permission: "hr", State: "ACTIVE", ExpectedVersion: terminal - 1,
		OperationID: "operator-s02-terminal-grant", Reason: "Synthetic denied terminal grant"}
	call(rootBearer, terminalGrantDenied, 400)
	if _, err = db.ExecContext(ctx, "UPDATE "+permissions+" SET state='ACTIVE',version=$1 WHERE actor_id=$2 AND permission='hr'", terminal, independentTarget); err == nil {
		t.Fatal("SQL accepted an unrevocable active grant")
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+commands+"(operation_id,admin_actor_id,target_actor_id,permission,state,expected_version,reason,result_version,previous_state) VALUES('operator-s02-terminal-sql',$1,$2,'hr','ACTIVE',$3,'Synthetic terminal grant',$4,'REVOKED')", original, independentTarget, terminal-1, terminal); err == nil {
		t.Fatal("SQL accepted an unrevocable active receipt")
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT state,version FROM "+permissions+" WHERE actor_id=$1 AND permission='hr'", independentTarget).Scan(&state, &version); err != nil || state != "REVOKED" || version != terminal-1 {
		t.Fatalf("denied grant changed owner state: %s %d %v", state, version, err)
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT count(*) FROM "+commands+" WHERE target_actor_id=$1 AND permission='hr'", independentTarget).Scan(&auditCount); err != nil || auditCount != 0 {
		t.Fatalf("denied grant wrote audit: %d %v", auditCount, err)
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT version FROM "+roles+" WHERE actor_id=$1 AND role='operator'", independentTarget).Scan(&roleVersion); err != nil || roleVersion != 2 {
		t.Fatalf("denied grant changed role revision: %d %v", roleVersion, err)
	}

	// Last admissible grant, immediate revocation, exact replay and SQL readback.
	if _, err = db.ExecContext(ctx, "INSERT INTO "+permissions+
		"(actor_id,role,permission,state,version) VALUES($1,'operator','marketing','REVOKED',$2)", independentTarget, terminal-2); err != nil {
		t.Fatal(err)
	}
	path = "/v1/operators/" + independentTarget + "/permissions/marketing"
	grant := OperatorPermissionCommand{TargetActorID: independentTarget, Permission: "marketing", State: "ACTIVE", ExpectedVersion: terminal - 2,
		OperationID: "operator-s02-last-grant", Reason: "Synthetic last reversible grant"}
	receipt := call(rootBearer, grant, 200)
	if receipt.Version != terminal-1 || receipt.State != "ACTIVE" || call(rootBearer, grant, 200) != receipt {
		t.Fatalf("last grant or replay mismatch: %+v", receipt)
	}
	currentBearer := makeBearer(independentTarget, 3)
	if _, err = NewVerifier(reader).VerifyPermission(ctx, "Bearer "+currentBearer, "marketing"); err != nil {
		t.Fatalf("last reversible grant not usable: %v", err)
	}
	revoke := grant
	revoke.State = "REVOKED"
	revoke.ExpectedVersion = terminal - 1
	revoke.OperationID = "operator-s02-last-revoke"
	receipt = call(rootBearer, revoke, 200)
	if receipt.Version != terminal || receipt.State != "REVOKED" || call(rootBearer, revoke, 200) != receipt {
		t.Fatalf("last revoke or replay mismatch: %+v", receipt)
	}
	if _, err = NewVerifier(reader).Verify(ctx, "Bearer "+currentBearer); !errors.Is(err, ErrUnauthorized) {
		t.Fatalf("last revoke did not invalidate affected session: %v", err)
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT state,version FROM "+permissions+" WHERE actor_id=$1 AND permission='marketing'", independentTarget).Scan(&state, &version); err != nil || state != "REVOKED" || version != terminal {
		t.Fatalf("last revoke owner readback: %s %d %v", state, version, err)
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT count(*) FROM "+commands+" WHERE target_actor_id=$1 AND permission='marketing'", independentTarget).Scan(&auditCount); err != nil || auditCount != 2 {
		t.Fatalf("last grant/revoke audit: %d %v", auditCount, err)
	}
	t.Log("TERMINAL_GRANT_DENIED last grant remains revocable; SQL, receipt replay and affected-session invalidation verified")

	// The security epoch is separate from the public permission revision.
	// A previously valid epoch-1 access/family must never become valid again
	// when an exhausted internal bigint epoch is recycled.
	const epochTarget = "operator-epoch-boundary-s02"
	if _, err = db.ExecContext(ctx, "INSERT INTO "+actors+"(id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp())", epochTarget); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+roles+"(actor_id,role,status) VALUES($1,'operator','ACTIVE'),($1,'customer','ACTIVE')", epochTarget); err != nil {
		t.Fatal(err)
	}
	staleBearer := makeBearer(epochTarget, 1)
	staleDigest, err := bearerDigest("Bearer " + staleBearer)
	if err != nil {
		t.Fatal(err)
	}
	staleGrant, err := reader.StartPersistent(ctx, staleDigest)
	if err != nil {
		t.Fatal(err)
	}
	staleRefresh, err := bearerDigest("Bearer " + staleGrant.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+roles+" SET version=$2 WHERE actor_id=$1 AND role='operator'", epochTarget, int64(math.MaxInt64)); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+permissions+"(actor_id,role,permission,state,version) VALUES($1,'operator','operations','ACTIVE',1)", epochTarget); err != nil {
		t.Fatal(err)
	}
	maxBearer := makeBearer(epochTarget, math.MaxInt64)
	maxDigest, err := bearerDigest("Bearer " + maxBearer)
	if err != nil {
		t.Fatal(err)
	}
	maxGrant, err := reader.StartPersistent(ctx, maxDigest)
	if err != nil {
		t.Fatal(err)
	}
	maxRefresh, err := bearerDigest("Bearer " + maxGrant.RefreshToken)
	if err != nil {
		t.Fatal(err)
	}
	futureBearer := makeBearer(epochTarget, 1)
	futureDigest, err := bearerDigest("Bearer " + futureBearer)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+sessions+" SET issued_at=clock_timestamp()+interval '1 minute',expires_at=clock_timestamp()+interval '20 minutes' WHERE token_digest=$1", futureDigest[:]); err != nil {
		t.Fatal(err)
	}
	customerRaw, customerDigest, err := randomPersistentToken()
	if err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+sessions+"(token_digest,actor_id,role,actor_version,role_version,issued_at,expires_at) VALUES($1,$2,'customer',1,1,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '20 minutes')", customerDigest[:], epochTarget); err != nil {
		t.Fatal(err)
	}
	if _, err = NewVerifier(reader).VerifyPermission(ctx, "Bearer "+maxBearer, "operations"); err != nil {
		t.Fatal(err)
	}
	path = "/v1/operators/" + epochTarget + "/permissions/operations"
	epochRevoke := OperatorPermissionCommand{TargetActorID: epochTarget, Permission: "operations", State: "REVOKED", ExpectedVersion: 1, OperationID: "operator-s02-epoch-revoke", Reason: "Synthetic internal epoch boundary revoke"}
	type concurrentRotation struct {
		value PersistentRotation
		err   error
	}
	race := make(chan concurrentRotation, 1)
	maxContext := &SessionContext{ActorID: epochTarget, Role: "operator", FamilyID: maxGrant.FamilyID}
	go func() {
		value, e := reader.RotatePersistent(ctx, maxRefresh, maxContext)
		race <- concurrentRotation{value, e}
	}()
	epochReceipt := call(rootBearer, epochRevoke, 200)
	outcome := <-race
	if outcome.err != nil && !errors.Is(outcome.err, ErrUnauthorized) {
		t.Fatalf("concurrent refresh unexpected error: %v", outcome.err)
	}
	if outcome.err == nil {
		if _, err = NewVerifier(reader).Verify(ctx, "Bearer "+outcome.value.AccessToken); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("racing access survived invalidation: %v", err)
		}
		d, e := bearerDigest("Bearer " + outcome.value.RefreshToken)
		if e != nil {
			t.Fatal(e)
		}
		if _, err = reader.RotatePersistent(ctx, d, maxContext); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("racing refresh survived invalidation: %v", err)
		}
	}
	if epochReceipt.Version != 2 || epochReceipt.State != "REVOKED" || call(rootBearer, epochRevoke, 200) != epochReceipt {
		t.Fatalf("epoch revoke receipt: %+v", epochReceipt)
	}
	for _, token := range []string{staleBearer, maxBearer, futureBearer} {
		if _, err = NewVerifier(reader).Verify(ctx, "Bearer "+token); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("old access survived role epoch reset: %v", err)
		}
	}
	for _, credential := range []struct {
		digest [32]byte
		family string
	}{{staleRefresh, staleGrant.FamilyID}, {maxRefresh, maxGrant.FamilyID}} {
		expected := &SessionContext{ActorID: epochTarget, Role: "operator", FamilyID: credential.family}
		if _, err = reader.RotatePersistent(ctx, credential.digest, expected); !errors.Is(err, ErrUnauthorized) {
			t.Fatalf("old refresh survived role epoch reset: %v", err)
		}
	}
	if _, err = NewVerifier(reader).Verify(ctx, "Bearer "+customerRaw); err != nil {
		t.Fatalf("unrelated role revoked: %v", err)
	}
	if err = verifyDB.QueryRowContext(ctx, "SELECT version FROM "+roles+" WHERE actor_id=$1 AND role='operator'", epochTarget).Scan(&roleVersion); err != nil || roleVersion != 1 {
		t.Fatalf("recycled epoch=%d err=%v", roleVersion, err)
	}
	var unrevokedFamilies int
	if err = verifyDB.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".auth_session_families WHERE actor_id=$1 AND role='operator' AND revoked_at IS NULL", epochTarget).Scan(&unrevokedFamilies); err != nil || unrevokedFamilies != 0 {
		t.Fatalf("live old families=%d err=%v", unrevokedFamilies, err)
	}
	var unrevokedOld int
	if err = verifyDB.QueryRowContext(ctx, "SELECT count(*) FROM "+sessions+" WHERE actor_id=$1 AND role='operator' AND role_version=1 AND revoked_at IS NULL", epochTarget).Scan(&unrevokedOld); err != nil || unrevokedOld != 0 {
		t.Fatalf("reusable epoch old access=%d err=%v", unrevokedOld, err)
	}
	freshBearer := makeBearer(epochTarget, 1)
	if _, err = NewVerifier(reader).Verify(ctx, "Bearer "+freshBearer); err != nil {
		t.Fatalf("new epoch session denied: %v", err)
	}
	if _, err = NewVerifier(reader).VerifyPermission(ctx, "Bearer "+freshBearer, "operations"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("revoked grant resurrected: %v", err)
	}
	t.Log("ROLE_EPOCH_REUSE: durable revoke, stale/future/current access and refresh denied, racing refresh invalidated, unrelated role preserved")
	// Native policy callers may check two scopes in separate HTTP requests.
	// The same bearer must never combine scopes from distinct role epochs.
	// Browser operation admission uses the same owner's compound snapshot.
	for _, domain := range []string{"operations", "merchant"} {
		actor := "operator-compound-" + domain + "-s02"
		if _, err = db.ExecContext(ctx, "INSERT INTO "+actors+"(id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp())", actor); err != nil {
			t.Fatal(err)
		}
		if _, err = db.ExecContext(ctx, "INSERT INTO "+roles+"(actor_id,role,status) VALUES($1,'operator','ACTIVE')", actor); err != nil {
			t.Fatal(err)
		}
		change := func(permission, state string, version int64) {
			t.Helper()
			path = "/v1/operators/" + actor + "/permissions/" + permission
			command := OperatorPermissionCommand{
				TargetActorID: actor, Permission: permission, State: state, ExpectedVersion: version,
				OperationID: fmt.Sprintf("operator-compound-%s-%s-%d", domain, permission, version),
				Reason:      "Synthetic compound policy authority transition",
			}
			got := call(rootBearer, command, http.StatusOK)
			if got.State != state || got.Version != version+1 || got.TargetActorID != actor {
				t.Fatalf("%s permission transition mismatch: %+v", domain, got)
			}
		}
		fresh := func() string {
			t.Helper()
			var version int64
			if e := db.QueryRowContext(ctx, "SELECT version FROM "+roles+" WHERE actor_id=$1 AND role='operator'", actor).Scan(&version); e != nil {
				t.Fatal(e)
			}
			return makeBearer(actor, version)
		}
		check := func(bearer, permission string, want int) {
			t.Helper()
			req, e := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/v1/operators/me/permissions/"+permission, nil)
			if e != nil {
				t.Fatal(e)
			}
			req.Header.Set("Authorization", "Bearer "+bearer)
			resp, e := client.Do(req)
			if e != nil {
				t.Fatal(e)
			}
			defer resp.Body.Close()
			if resp.StatusCode != want || resp.Header.Get("Cache-Control") != "no-store" {
				t.Fatalf("%s/%s decision status=%d want=%d cache=%s", domain, permission, resp.StatusCode, want, resp.Header.Get("Cache-Control"))
			}
			if want == http.StatusOK {
				var got struct {
					ActorID    string `json:"actorId"`
					Permission string `json:"permission"`
				}
				if e = json.NewDecoder(io.LimitReader(resp.Body, 2048)).Decode(&got); e != nil || got.ActorID != actor || got.Permission != permission {
					t.Fatalf("%s wrong effective scope receipt: %+v %v", domain, got, e)
				}
			}
		}
		checkCompound := func(bearer string, want error) {
			t.Helper()
			digest, e := bearerDigest("Bearer " + bearer)
			if e != nil {
				t.Fatal(e)
			}
			for _, scopes := range [][]string{{"platform_policies", domain}, {domain, "platform_policies"}} {
				got, e := reader.LookupPermissions(ctx, digest, scopes)
				if !errors.Is(e, want) || (want == nil && (got.ActorID != actor || got.Role != "operator")) {
					t.Fatalf("%s compound decision %v principal=%+v error=%v want=%v", domain, scopes, got, e, want)
				}
				req, e := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/v1/operators/me/permission-sets/"+strings.Join(scopes, ","), nil)
				if e != nil {
					t.Fatal(e)
				}
				req.Header.Set("Authorization", "Bearer "+bearer)
				resp, e := client.Do(req)
				if e != nil {
					t.Fatal(e)
				}
				expected := http.StatusOK
				switch want {
				case ErrUnauthorized:
					expected = http.StatusUnauthorized
				case ErrForbidden:
					expected = http.StatusForbidden
				}
				if resp.StatusCode != expected || resp.Header.Get("Cache-Control") != "no-store" {
					resp.Body.Close()
					t.Fatalf("compound HTTP status=%d want=%d", resp.StatusCode, expected)
				}
				if expected == http.StatusOK {
					var evidence struct {
						ActorID     string   `json:"actorId"`
						Permissions []string `json:"permissions"`
					}
					e = json.NewDecoder(io.LimitReader(resp.Body, 2048)).Decode(&evidence)
					if e != nil || evidence.ActorID != actor || strings.Join(evidence.Permissions, ",") != strings.Join(scopes, ",") {
						resp.Body.Close()
						t.Fatalf("incorrect compound HTTP receipt: %+v %v", evidence, e)
					}
				}
				resp.Body.Close()
			}
		}
		change("platform_policies", "ACTIVE", 0)
		old := fresh()
		check(old, "platform_policies", http.StatusOK)
		check(old, domain, http.StatusForbidden)
		checkCompound(old, ErrForbidden)
		change(domain, "ACTIVE", 0)
		check(old, domain, http.StatusUnauthorized)
		checkCompound(old, ErrUnauthorized)
		both := fresh()
		check(both, "platform_policies", http.StatusOK)
		check(both, domain, http.StatusOK)
		checkCompound(both, nil)
		// Force the role epoch change between two individually valid reads.
		change("platform_policies", "REVOKED", 1)
		check(both, domain, http.StatusUnauthorized)
		checkCompound(both, ErrUnauthorized)
		domainOnly := fresh()
		check(domainOnly, domain, http.StatusOK)
		check(domainOnly, "platform_policies", http.StatusForbidden)
		checkCompound(domainOnly, ErrForbidden)
		change("platform_policies", "ACTIVE", 2)
		check(domainOnly, "platform_policies", http.StatusUnauthorized)
		checkCompound(domainOnly, ErrUnauthorized)
		both = fresh()
		check(both, domain, http.StatusOK)
		checkCompound(both, nil)
		change(domain, "REVOKED", 1)
		check(both, "platform_policies", http.StatusUnauthorized)
		checkCompound(both, ErrUnauthorized)
		platformOnly := fresh()
		check(platformOnly, "platform_policies", http.StatusOK)
		check(platformOnly, domain, http.StatusForbidden)
		checkCompound(platformOnly, ErrForbidden)
		var count int
		if e := verifyDB.QueryRowContext(ctx, "SELECT count(*) FROM "+commands+" WHERE target_actor_id=$1", actor).Scan(&count); e != nil || count != 5 {
			t.Fatalf("%s compound lifecycle audit count=%d err=%v", domain, count, e)
		}
	}
	t.Log("COMPOUND_POLICY_EPOCH: both domain pairs, both read orders, revoked bearer and fresh scope snapshot verified through real owner HTTP and SQL")

}
