package captainstanding

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/notifications"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	_ "github.com/lib/pq"
)

// Regression for relative owner source: these tests execute from the package directory.
func TestCaptainJoinedOwnerMigrationSourcePaths(t *testing.T) {
	for _, entry := range []struct {
		owner, name string
	}{
		{"identity", "20_sessions.sql"},
		{"dsh", "50_captains.sql"},
	} {
		file := filepath.Join(captainJoinedMigrationDir(entry.owner), entry.name)
		if _, err := os.Stat(file); err != nil {
			t.Fatalf("missing %s migration via actual joined-test source path %s: %v", entry.owner, file, err)
		}
	}
}

// captainJoinedMigrationDir resolves each canonical owner's migration source
// relative to this package, not relative to the DSH service root.
func captainJoinedMigrationDir(owner string) string {
	if owner == "identity" {
		return filepath.Join("..", "..", "..", "..", "identity", "database", "schema")
	}
	return filepath.Join("..", "..", "..", "database", "schema")
}

// The opt-in joined acceptance test starts TWO real Go owner servers against
// separate owner databases in ONE disposable PostgreSQL. It never connects to BThwani's retained runtime.
func TestCaptainJoinedRealHTTPAndPostgres(t *testing.T) {
	if os.Getenv("BTHWANI_CAPTAIN_JOINED_HTTP_TEST") != "true" {
		t.Skip("NOT_RUN: opt in to isolated joined Captain owner test")
	}
	dsn := os.Getenv("BTHWANI_CAPTAIN_TEST_DATABASE_URL")
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		!isolatedCaptainTestDSN(dsn, os.Getenv("BTHWANI_CAPTAIN_TEST_CONTAINER"), os.Getenv("PGHOSTADDR"), os.Getenv("PGSERVICE")) {
		t.Fatal("joined Captain test requires its exact disposable owner connection")
	}
	u, err := url.Parse(dsn)
	if err != nil {
		t.Fatal("admitted connection cannot be parsed")
	}
	password, _ := u.User.Password()
	ctx, cancel := context.WithTimeout(context.Background(), 65*time.Second)
	t.Cleanup(cancel)
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	db.SetMaxOpenConns(8)
	identityDB, identityDSN := testfixture.OpenJoinedIdentity(t)
	identityDB.SetMaxOpenConns(8)
	nonce := make([]byte, 5)
	if _, err = rand.Read(nonce); err != nil {
		t.Fatal(err)
	}
	suffix := fmt.Sprintf("%x", nonce)
	identitySchema := "identity_test_captain_joined_" + suffix
	dshSchema := "dsh_test_captain_joined_" + suffix
	registerCleanup := func(ownerDB *sql.DB, schema string) {
		t.Cleanup(func() {
			cleanupCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
			defer stop()
			if _, err := ownerDB.ExecContext(cleanupCtx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
				t.Error("failed to remove owned synthetic schema")
			}
		})
	}
	testfixture.Fresh(t, ctx, identityDB, "identity", identitySchema, captainJoinedMigrationDir("identity"))
	registerCleanup(identityDB, identitySchema)
	testfixture.Fresh(t, ctx, db, "dsh", dshSchema, captainJoinedMigrationDir("dsh"))
	registerCleanup(db, dshSchema)

	actors := identitySchema + ".actors"
	roles := identitySchema + ".actor_roles"
	sessions := identitySchema + ".auth_sessions"
	permissions := identitySchema + ".operator_permissions"
	customer := "captain-joined-s02-a"
	secondCustomer := "captain-joined-s02-b"
	operator := "operator-joined-s02"
	for _, actor := range []string{customer, secondCustomer, operator} {
		if _, err = identityDB.ExecContext(ctx, "INSERT INTO "+actors+
			" (id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp()-interval '1 hour')", actor); err != nil {
			t.Fatal(err)
		}
	}
	for _, entry := range []struct{ actor, role string }{{customer, "customer"}, {secondCustomer, "customer"}, {operator, "operator"}} {
		if _, err = identityDB.ExecContext(ctx, "INSERT INTO "+roles+
			" (actor_id,role,status) VALUES($1,$2,'ACTIVE')", entry.actor, entry.role); err != nil {
			t.Fatal(err)
		}
	}
	createBearer := func(actor, role string) string {
		t.Helper()
		raw := make([]byte, 32)
		if _, err = rand.Read(raw); err != nil {
			t.Fatal(err)
		}
		token := base64.RawURLEncoding.EncodeToString(raw)
		digest := sha256.Sum256(raw)
		_, err = identityDB.ExecContext(ctx, "INSERT INTO "+sessions+
			" (token_digest,actor_id,role,actor_version,role_version,issued_at,expires_at) VALUES($1,$2,$3,1,1,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '30 minutes')", digest[:], actor, role)
		if err != nil {
			t.Fatal(err)
		}
		return token
	}
	customerBearer := createBearer(customer, "customer")
	anotherBearer := createBearer(secondCustomer, "customer")
	operatorBearer := createBearer(operator, "operator")

	// All processes are owned by this test, share only this ephemeral namespace,
	// and cannot reach networked hosts (Docker --network none).
	identityURL := "http://127.0.0.1:33421"
	dshURL := "http://127.0.0.1:33422"
	start := func(binary string, env ...string) *exec.Cmd {
		t.Helper()
		if _, err = os.Stat(binary); err != nil {
			t.Fatalf("missing separately built real owner binary %s: %v", binary, err)
		}
		child := exec.CommandContext(ctx, binary)
		child.Env = append(os.Environ(), env...)
		// Owner process stderr can contain sensitive config; never echo it in tests.
		child.Stderr = io.Discard
		if err = child.Start(); err != nil {
			t.Fatalf("cannot start %s: %v", binary, err)
		}
		t.Cleanup(func() {
			if child.Process != nil {
				_ = child.Process.Kill()
				_ = child.Wait()
			}
		})
		return child
	}
	start("/agent02/bin/identity",
		"BTHWANI_ISOLATED_TEST_MODE=true",
		"IDENTITY_DB_SCHEMA="+identitySchema,
		"IDENTITY_TEST_DATABASE_URL="+identityDSN,
		"IDENTITY_DEV_LISTEN_ADDR=127.0.0.1:33421",
		"IDENTITY_ENABLE_ISOLATED_CAPTAIN_ADMISSION=true",
		"IDENTITY_DSH_CAPTAIN_STANDING_URL="+dshURL,
		"IDENTITY_SYNTHETIC_PHONE_AUTH=false")
	start("/agent02/bin/dsh",
		"BTHWANI_ISOLATED_TEST_MODE=true",
		"DSH_DB_SCHEMA="+dshSchema,
		"REF_POSTGRES_USER="+testfixture.CaptainRole,
		"REF_POSTGRES_PASSWORD="+password,
		"REF_POSTGRES_DB="+testfixture.CaptainDatabase,
		"DSH_DB_HOST=127.0.0.1",
		"DSH_LISTEN_ADDR=127.0.0.1:33422",
		"DSH_IDENTITY_VERIFIER_URL="+identityURL,
		"DSH_ENABLE_ISOLATED_CAPTAIN_STANDING=true",
		"DSH_ENABLE_ISOLATED_STORE_AVAILABILITY=false")
	httpClient := &http.Client{
		Timeout:       3 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	for _, site := range []struct {
		path   string
		expect int
	}{{identityURL + "/health", 200}, {dshURL + "/v1/captains/me/standing", 401}} {
		ready := false
		for count := 0; count < 60; count++ {
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, site.path, nil)
			resp, e := httpClient.Do(req)
			if e == nil {
				io.Copy(io.Discard, resp.Body)
				resp.Body.Close()
				if resp.StatusCode == site.expect {
					ready = true
					break
				}
			}
			time.Sleep(100 * time.Millisecond)
		}
		if !ready {
			t.Fatalf("real owner %s did not reach expected status %d", site.path, site.expect)
		}
	}

	type ownerReply struct {
		ActorID     string               `json:"actorId"`
		Status      string               `json:"status"`
		Version     int64                `json:"version"`
		AccessToken string               `json:"accessToken"`
		Role        string               `json:"role"`
		Items       []notifications.Item `json:"items"`
		UnreadCount int64                `json:"unreadCount"`
		ID          string               `json:"id"`
		Read        bool                 `json:"read"`
	}
	send := func(method, path, bearer, payload string, expect int) ownerReply {
		t.Helper()
		var body io.Reader
		if payload != "" {
			body = strings.NewReader(payload)
		}
		req, err := http.NewRequestWithContext(ctx, method, path, body)
		if err != nil {
			t.Fatal(err)
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		req.Header.Set("X-Actor-ID", secondCustomer)
		req.Header.Set("X-Role", "operator")
		if payload != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := httpClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s owner call failed: %v", method, path, err)
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 8192))
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != expect {
			t.Fatalf("%s %s status=%d want=%d (body suppressed)", method, path, resp.StatusCode, expect)
		}
		if resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("%s missing no-store", path)
		}
		if expect == http.StatusNoContent {
			if len(raw) != 0 {
				t.Fatal("bodyless owner receipt contained a body")
			}
			return ownerReply{}
		}
		if expect >= 400 {
			return ownerReply{}
		}
		var v ownerReply
		if err = json.Unmarshal(raw, &v); err != nil {
			t.Fatalf("%s invalid owner JSON: %v", path, err)
		}
		return v
	}
	application := dshURL + "/v1/actors/me/captain-application"
	eligibility := dshURL + "/v1/actors/me/captain-eligibility"
	operatorStanding := dshURL + "/v1/operators/captains/" + customer + "/standing"
	queue := func(query, bearer string, expect int) StandingPage {
		t.Helper()
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, dshURL+"/v1/operators/captains"+query, nil)
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		req.Header.Set("X-Actor-ID", operator)
		req.Header.Set("X-Role", "operator")
		resp, err := httpClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != expect || resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("Operator queue status=%d expected=%d", resp.StatusCode, expect)
		}
		var page StandingPage
		if expect == 200 {
			raw, err := io.ReadAll(io.LimitReader(resp.Body, 16384))
			if err != nil {
				t.Fatal(err)
			}
			if json.Unmarshal(raw, &page) != nil {
				t.Fatal("invalid Operator queue")
			}
			var projection struct {
				Items []map[string]any `json:"items"`
			}
			if json.Unmarshal(raw, &projection) != nil {
				t.Fatal("invalid review projection")
			}
			for _, item := range projection.Items {
				if len(item) != 3 || item["actorId"] == nil || item["status"] == nil || item["version"] == nil {
					t.Fatal("private Identity/audit facts leaked into review queue")
				}
			}
		}
		return page
	}
	admit := identityURL + "/v1/actors/me/captain-role"
	resume := identityURL + "/v1/actors/me/captain-session"
	applied := send("POST", application, customerBearer, "", 200)
	if applied.ActorID != customer || applied.Status != "PENDING" || applied.Version != 1 {
		t.Fatalf("pending application incorrect: %+v", applied)
	}
	// The same Identity bearer can read its own committed DSH application
	// after a lost POST response without issuing another mutation.
	pendingReadback := send("GET", application, customerBearer, "", 200)
	if pendingReadback.ActorID != customer || pendingReadback.Status != "PENDING" || pendingReadback.Version != 1 {
		t.Fatalf("DSH owner readback after POST differs from durable pending fact: %+v", pendingReadback)
	}
	// A second device can recover an uncertain first POST with the same
	// verified Customer actor, not create a second application or Captain role.
	secondDeviceBearer := createBearer(customer, "customer")
	recovered := send("POST", application, secondDeviceBearer, "", 200)
	if recovered.ActorID != pendingReadback.ActorID || recovered.Status != "PENDING" ||
		recovered.Version != pendingReadback.Version {
		t.Fatalf("same actor on a second device duplicated application: %+v", recovered)
	}
	secondDeviceRead := send("GET", application, secondDeviceBearer, "", 200)
	if secondDeviceRead.ActorID != customer || secondDeviceRead.Status != "PENDING" ||
		secondDeviceRead.Version != 1 {
		t.Fatalf("second device cannot read recovered owner record: %+v", secondDeviceRead)
	}
	var applicationRows int
	if err = db.QueryRowContext(ctx,
		"SELECT count(*) FROM "+dshSchema+".captain_standing WHERE actor_id=$1", customer).
		Scan(&applicationRows); err != nil || applicationRows != 1 {
		t.Fatalf("second device must retain exactly one durable application: count=%d err=%v", applicationRows, err)
	}
	send("GET", application, anotherBearer, "", 404)
	send("GET", application, operatorBearer, "", 403)
	send("GET", application+"?actorId="+secondCustomer, customerBearer, "", 400)
	queue("", "", 401)
	queue("", customerBearer, 403)
	queue("", operatorBearer, 403)
	send("GET", operatorStanding, customerBearer, "", 403)
	send("GET", operatorStanding, operatorBearer, "", 403)
	send("GET", eligibility, customerBearer, "", 403)
	send("POST", admit, customerBearer, "", 403)
	send("GET", eligibility, anotherBearer, "", 403)
	send("GET", dshURL+"/v1/captains/me/standing", customerBearer, "", 403)
	approval := `{"status":"APPROVED","expectedVersion":1,"operationId":"cap-joined-approval-01","reason":"synthetic separate Operator approval"}`
	send("PATCH", operatorStanding, operatorBearer, approval, 403)
	var before int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+".captain_standing_audit").Scan(&before); err != nil || before != 0 {
		t.Fatalf("forbidden operator mutation wrote audit count=%d err=%v", before, err)
	}
	// Synthetic fixture grants only the explicitly registered 'operations' scope;
	// this is NOT the original Operator, nor a live user or permission flow.
	_, err = identityDB.ExecContext(ctx, "INSERT INTO "+permissions+
		"(actor_id,role,permission,state) VALUES($1,'operator','operations','ACTIVE')", operator)
	if err != nil {
		t.Fatal(err)
	}
	// Both applications enter through DSH's actual owner HTTP writer, never SQL.
	secondPending := send("POST", application, anotherBearer, "", 200)
	if secondPending.Status != "PENDING" || secondPending.Version != 1 {
		t.Fatal("second application not owner-created")
	}
	firstReview := queue("?status=PENDING&limit=1", operatorBearer, 200)
	if len(firstReview.Items) != 1 || firstReview.Items[0].ActorID != customer || firstReview.NextCursor == "" {
		t.Fatalf("pending queue missing first applicant: %+v", firstReview)
	}
	secondReview := queue("?status=PENDING&limit=1&cursor="+firstReview.NextCursor, operatorBearer, 200)
	if len(secondReview.Items) != 1 || secondReview.Items[0].ActorID != secondCustomer || secondReview.NextCursor != "" {
		t.Fatalf("pending keyset lost second applicant: %+v", secondReview)
	}
	queue("?status=APPROVED&cursor="+firstReview.NextCursor, operatorBearer, 400)
	currentPending := send("GET", operatorStanding, operatorBearer, "", 200)
	if currentPending.Status != "PENDING" || currentPending.Version != 1 {
		t.Fatal("Operator detail did not reflect pending durable version")
	}
	accepted := send("PATCH", operatorStanding, operatorBearer, approval, 200)
	if accepted.ActorID != customer || accepted.Status != "APPROVED" || accepted.Version != 2 {
		t.Fatalf("actual Operator approval not persisted: %+v", accepted)
	}
	if approvedReadback := send("GET", application, customerBearer, "", 200); approvedReadback.ActorID != customer ||
		approvedReadback.Status != "APPROVED" || approvedReadback.Version != 2 {
		t.Fatalf("DSH Customer readback did not reflect Operator-approved standing: %+v", approvedReadback)
	}
	inboxPath := dshURL + notifications.InboxPath
	ackPath := inboxPath + "/captain-standing-2/read"
	send("GET", inboxPath, "", "", 401)
	send("GET", inboxPath, operatorBearer, "", 403)
	send("GET", inboxPath+"?actorId="+secondCustomer, customerBearer, "", 400)
	if page := send("GET", inboxPath, anotherBearer, "", 200); page.ActorID != secondCustomer || page.Items == nil || len(page.Items) != 0 || page.UnreadCount != 0 {
		t.Fatal("foreign recipient received notification")
	}
	send("POST", ackPath, anotherBearer, "", 404)
	if page := send("GET", inboxPath, customerBearer, "", 200); page.ActorID != customer || len(page.Items) != 1 || page.UnreadCount != 1 ||
		page.Items[0].ID != "captain-standing-2" || page.Items[0].Kind != "CAPTAIN_STANDING_APPROVED" || page.Items[0].Read {
		t.Fatal("actual committed approval notification missing")
	}

	// Revoke an independent synthetic session exactly at the authority
	// observation preceding or following the durable acknowledgement. The
	// genuine Identity endpoint supplies the rejection and PostgreSQL
	// supplies the independent readback. Existing sessions must survive.
	if !t.Run("NotificationCommitAuthority", func(t *testing.T) {
		owner, err := identityaccess.NewIdentitySessionHTTP(identityURL)
		if err != nil {
			t.Fatal(err)
		}
		inbox, err := notifications.NewRepository(db, dshSchema)
		if err != nil {
			t.Fatal(err)
		}
		path := notifications.InboxPath + "/captain-standing-2/read"
		var first sql.NullTime
		for _, tc := range []struct {
			name       string
			at, status int
			code       string
			read       bool
		}{
			{"revoked-before-commit", 2, http.StatusUnauthorized, "UNAUTHORIZED", false},
			{"revoked-after-commit", 3, http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN", true},
		} {
			if !t.Run(tc.name, func(t *testing.T) {
				token := createBearer(customer, "customer")
				var logoutErr error
				identity := &timedIdentityObservation{IdentitySessionHTTP: owner, at: tc.at, before: func(c context.Context) error {
					req, e := http.NewRequestWithContext(c, http.MethodDelete, identityURL+"/v1/sessions/current", nil)
					if e != nil {
						return e
					}
					req.Header.Set("Authorization", "Bearer "+token)
					res, e := httpClient.Do(req)
					if e != nil {
						return e
					}
					defer res.Body.Close()
					if res.StatusCode != http.StatusNoContent {
						return fmt.Errorf("logout status=%d", res.StatusCode)
					}
					return nil
				}}
				req := httptest.NewRequestWithContext(ctx, http.MethodPost, path, nil)
				req.Header.Set("Authorization", "Bearer "+token)
				w := httptest.NewRecorder()
				notifications.NewHandler(identity, inbox).ServeHTTP(w, req)
				logoutErr = identity.failure
				var body map[string]string
				if logoutErr != nil || identity.calls != tc.at || w.Code != tc.status ||
					json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body) != 1 || body["error"] != tc.code ||
					w.Header().Get("Cache-Control") != "no-store" {
					t.Errorf("ack status=%d calls=%d want=%d/%d logout=%v body=%s", w.Code, identity.calls, tc.status, tc.at, logoutErr, w.Body.String())
				}
				if err := db.QueryRowContext(ctx, "SELECT read_at FROM "+dshSchema+".actor_notifications WHERE recipient_actor_id=$1 AND event_id='captain-standing-2'", customer).Scan(&first); err != nil || first.Valid != tc.read {
					t.Errorf("durable acknowledgement=%v want=%v err=%v", first.Valid, tc.read, err)
				}
			}) {
				t.FailNow()
			}
		}
		got := send("POST", ackPath, secondDeviceBearer, "", 200)
		if got.ActorID != customer || !got.Read || got.ID != "captain-standing-2" {
			t.Fatal("successor receipt not recovered")
		}
		var recovered sql.NullTime
		if err := db.QueryRowContext(ctx, "SELECT read_at FROM "+dshSchema+".actor_notifications WHERE recipient_actor_id=$1 AND event_id='captain-standing-2'", customer).Scan(&recovered); err != nil || !recovered.Valid || !recovered.Time.Equal(first.Time) {
			t.Fatalf("successor rewrote original acknowledgement: %v", err)
		}
		t.Log("NOTIFICATION_COMMIT_AUTHORITY_PASS precommit=0 postcommit=1 identity_logout=true exact_recovery=true")
	}) {
		t.FailNow()
	}
	for _, token := range []string{customerBearer, secondDeviceBearer} {
		if ack := send("POST", ackPath, token, "", 200); ack.ActorID != customer || ack.ID != "captain-standing-2" || !ack.Read {
			t.Fatal("same recipient acknowledgement did not recover confirmed result")
		}
	}
	if page := send("GET", inboxPath, secondDeviceBearer, "", 200); page.ActorID != customer || len(page.Items) != 1 || !page.Items[0].Read || page.UnreadCount != 0 {
		t.Fatal("second device did not recover durable read state")
	}
	approvedReview := queue("?status=APPROVED", operatorBearer, 200)
	if len(approvedReview.Items) != 1 || approvedReview.Items[0].ActorID != customer || approvedReview.Items[0].Version != 2 {
		t.Fatalf("approved queue stale after existing PATCH: %+v", approvedReview)
	}
	remainingReview := queue("", operatorBearer, 200)
	if len(remainingReview.Items) != 1 || remainingReview.Items[0].ActorID != secondCustomer {
		t.Fatal("approved applicant remained in pending queue")
	}
	if current := send("GET", operatorStanding, operatorBearer, "", 200); current.Version != 2 || current.Status != "APPROVED" {
		t.Fatal("approved detail not current")
	}
	allowed := send("GET", eligibility, customerBearer, "", 200)
	if allowed.ActorID != customer || allowed.Status != "APPROVED" {
		t.Fatalf("wrong eligibility actor %+v", allowed)
	}
	issued := send("POST", admit, customerBearer, "", 201)
	if len(issued.AccessToken) != 43 {
		t.Fatal("no real Identity Captain bearer issued")
	}
	captain := issued.AccessToken
	current := send("GET", identityURL+"/v1/sessions/current", captain, "", 200)
	if current.ActorID != customer || current.Role != "captain" {
		t.Fatalf("Identity Captain principal incorrect: %+v", current)
	}
	standing := send("GET", dshURL+"/v1/captains/me/standing", captain, "", 200)
	if standing.ActorID != customer || standing.Version != 2 {
		t.Fatalf("Captain current DSH standing incorrect: %+v", standing)
	}
	if page := send("GET", inboxPath, captain, "", 200); page.ActorID != customer || len(page.Items) != 1 ||
		page.Items[0].ID != "captain-standing-2" || !page.Items[0].Read || page.UnreadCount != 0 {
		t.Fatal("Captain session did not recover the same recipient receipt")
	}
	send("POST", admit, customerBearer, "", 409)
	// Re-entry is independent sign-in, not a refresh or role-wide revocation.
	secondCaptain := send("POST", resume, customerBearer, "", 200).AccessToken
	if len(secondCaptain) != 43 || secondCaptain == captain {
		t.Fatal("Captain re-entry did not issue a distinct credential")
	}
	for _, token := range []string{captain, secondCaptain} {
		if principal := send("GET", identityURL+"/v1/sessions/current", token, "", 200); principal.ActorID != customer || principal.Role != "captain" {
			t.Fatal("independent Captain session has incorrect principal")
		}
		if standing := send("GET", dshURL+"/v1/captains/me/standing", token, "", 200); standing.ActorID != customer || standing.Version != 2 {
			t.Fatal("independent Captain session lost approved standing")
		}
		if page := send("GET", inboxPath, token, "", 200); page.ActorID != customer || len(page.Items) != 1 ||
			page.Items[0].ID != "captain-standing-2" || !page.Items[0].Read || page.UnreadCount != 0 {
			t.Fatal("independent Captain session lost durable recipient receipt")
		}
	}

	suspension := `{"status":"SUSPENDED","expectedVersion":2,"operationId":"cap-joined-suspend-01","reason":"synthetic suspension"}`
	stopped := send("PATCH", operatorStanding, operatorBearer, suspension, 200)
	if stopped.Status != "SUSPENDED" || stopped.Version != 3 {
		t.Fatalf("DSH suspension failed: %+v", stopped)
	}
	// DSH suspension applies to both credentials, not to Identity's
	// independent session lifecycle. Logout subsequently retires only one.
	for _, token := range []string{captain, secondCaptain} {
		send("GET", identityURL+"/v1/sessions/current", token, "", 200)
		send("GET", dshURL+"/v1/captains/me/standing", token, "", 403)
	}
	send("DELETE", identityURL+"/v1/sessions/current", captain, "", 204)
	send("GET", identityURL+"/v1/sessions/current", captain, "", 401)
	send("GET", inboxPath, captain, "", 401)
	send("DELETE", identityURL+"/v1/sessions/current", captain, "", 401)
	send("GET", identityURL+"/v1/sessions/current", secondCaptain, "", 200)
	send("GET", dshURL+"/v1/captains/me/standing", secondCaptain, "", 403)
	send("GET", identityURL+"/v1/sessions/current", customerBearer, "", 200)
	send("GET", eligibility, customerBearer, "", 403)
	send("GET", application, customerBearer, "", 403)
	send("POST", resume, customerBearer, "", 403)
	send("POST", admit, anotherBearer, "", 403)
	oldReplay := send("PATCH", operatorStanding, operatorBearer, approval, 200)
	if oldReplay.Status != "APPROVED" || oldReplay.Version != 2 {
		t.Fatalf("old operation replay returned newer result: %+v", oldReplay)
	}
	// Standing suspension denies delivery authority, not the actor's ability
	// to read its own committed account notification using a Customer session.
	if page := send("GET", inboxPath, customerBearer, "", 200); page.ActorID != customer || len(page.Items) != 2 || page.UnreadCount != 1 ||
		page.Items[0].ID != "captain-standing-3" || page.Items[0].Kind != "CAPTAIN_STANDING_SUSPENDED" || page.Items[0].Read ||
		page.Items[1].ID != "captain-standing-2" || !page.Items[1].Read {
		t.Fatal("suspension or replay produced wrong notification state")
	}
	if current := send("GET", operatorStanding, operatorBearer, "", 200); current.Version != 3 || current.Status != "SUSPENDED" {
		t.Fatal("historical PATCH replay changed current review detail")
	}
	if suspended := queue("?status=SUSPENDED", operatorBearer, 200); len(suspended.Items) != 1 || suspended.Items[0].Version != 3 {
		t.Fatal("suspended review queue not current")
	}
	if approved := queue("?status=APPROVED", operatorBearer, 200); len(approved.Items) != 0 {
		t.Fatal("suspended applicant remained approved in review queue")
	}
	// Existing synthetic permission/session fixtures are revoked independently.
	// Every queue/detail read must consult the current Identity owner again.
	if _, err = identityDB.ExecContext(ctx, "UPDATE "+permissions+" SET state='REVOKED' WHERE actor_id=$1 AND permission='operations'", operator); err != nil {
		t.Fatal(err)
	}
	queue("", operatorBearer, 403)
	send("GET", operatorStanding, operatorBearer, "", 403)
	if _, err = identityDB.ExecContext(ctx, "UPDATE "+sessions+" SET revoked_at=clock_timestamp() WHERE actor_id=$1 AND role='operator'", operator); err != nil {
		t.Fatal(err)
	}
	queue("", operatorBearer, 401)
	send("GET", operatorStanding, operatorBearer, "", 401)
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	independentIdentity, _ := testfixture.OpenJoinedIdentity(t)
	var finalStatus string
	var finalVersion int64
	if err = independent.QueryRowContext(ctx, "SELECT status,version FROM "+dshSchema+".captain_standing WHERE actor_id=$1", customer).Scan(&finalStatus, &finalVersion); err != nil || finalStatus != "SUSPENDED" || finalVersion != 3 {
		t.Fatalf("independent DSH durable read status=%s version=%d err=%v", finalStatus, finalVersion, err)
	}
	var auditCount int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+".captain_standing_audit WHERE actor_id=$1", customer).Scan(&auditCount); err != nil || auditCount != 2 {
		t.Fatalf("durable DSH audit count=%d err=%v", auditCount, err)
	}
	var notificationCount, readCount int
	if err = independent.QueryRowContext(ctx, "SELECT count(*),count(read_at) FROM "+dshSchema+".actor_notifications WHERE recipient_actor_id=$1", customer).Scan(&notificationCount, &readCount); err != nil || notificationCount != 2 || readCount != 1 {
		t.Fatalf("independent notification readback count=%d read=%d err=%v", notificationCount, readCount, err)
	}
	var roleCount int
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+roles+" WHERE actor_id=$1 AND role='captain' AND status='ACTIVE'", customer).Scan(&roleCount); err != nil || roleCount != 1 {
		t.Fatalf("Identity role count=%d err=%v", roleCount, err)
	}
	var sessionsCount, captainRevoked int
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*),count(revoked_at) FROM "+sessions+" WHERE actor_id=$1 AND role='captain'", customer).Scan(&sessionsCount, &captainRevoked); err != nil || sessionsCount != 2 || captainRevoked != 1 {
		t.Fatalf("durable Identity Captain credentials count=%d revoked=%d err=%v", sessionsCount, captainRevoked, err)
	}
	for _, entry := range []struct {
		token   string
		revoked bool
	}{{captain, true}, {secondCaptain, false}} {
		raw, decodeErr := base64.RawURLEncoding.DecodeString(entry.token)
		if decodeErr != nil {
			t.Fatal("issued credential encoding invalid")
		}
		digest := sha256.Sum256(raw)
		var revoked bool
		if err = independentIdentity.QueryRowContext(ctx, "SELECT revoked_at IS NOT NULL FROM "+sessions+" WHERE actor_id=$1 AND role='captain' AND token_digest=$2", customer, digest[:]).Scan(&revoked); err != nil || revoked != entry.revoked {
			t.Fatal("durable retirement did not match the presented credential")
		}
	}
	var revokedPermissions, revokedSessions int
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+permissions+" WHERE actor_id=$1 AND permission='operations' AND state='REVOKED'", operator).Scan(&revokedPermissions); err != nil || revokedPermissions != 1 {
		t.Fatal("revoked Operator permission not durable")
	}
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+sessions+" WHERE actor_id=$1 AND role='operator' AND revoked_at IS NOT NULL", operator).Scan(&revokedSessions); err != nil || revokedSessions != 1 {
		t.Fatal("revoked Operator session not durable")
	}

	t.Run("CaptainMutationCommitAuthority", func(t *testing.T) {
		// Add independent actors only in this disposable fixture. Revocation
		// uses Identity's real logout endpoint at a precise observation.
		const applicant = "captain-commit-authority-s02"
		const reviewer = "operator-commit-authority-s02"
		for _, v := range []struct{ actor, role string }{{applicant, "customer"}, {reviewer, "operator"}} {
			if _, e := identityDB.ExecContext(ctx, "INSERT INTO "+actors+" (id,status,verified_at) VALUES($1,'ACTIVE',clock_timestamp()-interval '1 hour')", v.actor); e != nil {
				t.Fatal(e)
			}
			if _, e := identityDB.ExecContext(ctx, "INSERT INTO "+roles+" (actor_id,role,status) VALUES($1,$2,'ACTIVE')", v.actor, v.role); e != nil {
				t.Fatal(e)
			}
		}
		if _, e := identityDB.ExecContext(ctx, "INSERT INTO "+permissions+" (actor_id,role,permission,state) VALUES($1,'operator','operations','ACTIVE')", reviewer); e != nil {
			t.Fatal(e)
		}
		owner, e := identityaccess.NewIdentitySessionHTTP(identityURL)
		if e != nil {
			t.Fatal(e)
		}
		standing, e := NewPostgresRepository(db, dshSchema)
		if e != nil {
			t.Fatal(e)
		}
		interest, e := NewPostgresInterestRepository(db, dshSchema)
		if e != nil {
			t.Fatal(e)
		}
		standingHandler := func(i identityaccess.Sessions) http.Handler { return NewHTTPHandler(NewService(i, standing)) }
		interestHandler := func(i identityaccess.Sessions) http.Handler {
			return NewInterestHTTPHandler(NewInterestService(i, interest))
		}
		observe := func(actor, role, method, path, body string, at int, mount func(identityaccess.Sessions) http.Handler) {
			t.Helper()
			token := createBearer(actor, role)
			fault := &timedIdentityObservation{IdentitySessionHTTP: owner, at: at, before: func(c context.Context) error {
				req, e := http.NewRequestWithContext(c, http.MethodDelete, identityURL+"/v1/sessions/current", nil)
				if e != nil {
					return e
				}
				req.Header.Set("Authorization", "Bearer "+token)
				res, e := httpClient.Do(req)
				if e != nil {
					return e
				}
				defer res.Body.Close()
				if res.StatusCode != 204 {
					return fmt.Errorf("logout status=%d", res.StatusCode)
				}
				return nil
			}}
			req := httptest.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+token)
			if body != "" {
				req.Header.Set("Content-Type", "application/json")
			}
			w := httptest.NewRecorder()
			mount(fault).ServeHTTP(w, req)
			want, code := 401, "UNAUTHORIZED"
			if at == 3 {
				want, code = 503, "OPERATION_RESULT_UNKNOWN"
			}
			var payload map[string]string
			if fault.failure != nil || fault.calls != at || w.Code != want || json.Unmarshal(w.Body.Bytes(), &payload) != nil || len(payload) != 1 || payload["error"] != code || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("authority observation %s/%d: status=%d calls=%d logout=%v", path, at, w.Code, fault.calls, fault.failure)
			}
		}
		observe(applicant, "customer", http.MethodPost, CaptainApplicationPath, "", 2, standingHandler)
		var count int
		if e := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+".captain_standing WHERE actor_id=$1", applicant).Scan(&count); e != nil || count != 0 {
			t.Fatalf("denied application effects=%d err=%v", count, e)
		}
		observe(applicant, "customer", http.MethodPost, CaptainApplicationPath, "", 3, standingHandler)
		got := send("GET", dshURL+CaptainApplicationPath, createBearer(applicant, "customer"), "", 200)
		if got.ActorID != applicant || got.Status != "PENDING" || got.Version != 1 {
			t.Fatal("application recovery mismatch")
		}
		path := OperatorCaptainsPath + "/" + applicant + "/standing"
		decision := `{"status":"APPROVED","expectedVersion":1,"operationId":"captain-commit-authority-01","reason":"synthetic current authority"}`
		observe(reviewer, "operator", http.MethodPatch, path, decision, 2, standingHandler)
		for _, table := range []string{"captain_standing_commands", "captain_standing_audit", "actor_notifications"} {
			key := "actor_id"
			if table == "actor_notifications" {
				key = "recipient_actor_id"
			}
			if e := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+"."+table+" WHERE "+key+"=$1", applicant).Scan(&count); e != nil || count != 0 {
				t.Fatalf("denied decision effects %s=%d err=%v", table, count, e)
			}
		}
		var current Standing
		if e := independent.QueryRowContext(ctx, "SELECT actor_id,status,version FROM "+dshSchema+".captain_standing WHERE actor_id=$1", applicant).Scan(&current.ActorID, &current.Status, &current.Version); e != nil || current.Status != Pending || current.Version != 1 {
			t.Fatalf("denied decision readback: %+v %v", current, e)
		}
		observe(reviewer, "operator", http.MethodPatch, path, decision, 3, standingHandler)
		got = send("PATCH", dshURL+path, createBearer(reviewer, "operator"), decision, 200)
		if got.ActorID != applicant || got.Status != "APPROVED" || got.Version != 2 {
			t.Fatal("decision recovery mismatch")
		}
		for _, table := range []string{"captain_standing_commands", "captain_standing_audit", "actor_notifications"} {
			key := "actor_id"
			if table == "actor_notifications" {
				key = "recipient_actor_id"
			}
			if e := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+dshSchema+"."+table+" WHERE "+key+"=$1", applicant).Scan(&count); e != nil || count != 1 {
				t.Fatalf("recovered decision effects %s=%d err=%v", table, count, e)
			}
		}
		if e := NewInterestService(nil, interest).Submit(ctx, InterestSubmission{Name: "Synthetic authority candidate", Phone: "770000098", City: "Sanaa", District: "Synthetic district", VehicleType: "NONE", PhoneType: "SMART"}); e != nil {
			t.Fatal(e)
		}
		var id int64
		var before, after, recovered sql.NullTime
		query := "SELECT id,contacted_at FROM " + dshSchema + ".captain_interest WHERE phone='770000098'"
		if e := independent.QueryRowContext(ctx, query).Scan(&id, &before); e != nil || before.Valid {
			t.Fatalf("contact fixture: %v", e)
		}
		contactPath := OperatorCaptainInterestPath + "/" + strconv.FormatInt(id, 10) + "/contact"
		observe(reviewer, "operator", http.MethodPatch, contactPath, `{"contacted":true}`, 2, interestHandler)
		if e := independent.QueryRowContext(ctx, query).Scan(&id, &before); e != nil || before.Valid {
			t.Fatalf("denied contact committed: %v", e)
		}
		observe(reviewer, "operator", http.MethodPatch, contactPath, `{"contacted":true}`, 3, interestHandler)
		if e := independent.QueryRowContext(ctx, query).Scan(&id, &after); e != nil || !after.Valid {
			t.Fatalf("missing committed contact: %v", e)
		}
		req := httptest.NewRequestWithContext(ctx, http.MethodPatch, contactPath, strings.NewReader(`{"contacted":true}`))
		req.Header.Set("Authorization", "Bearer "+createBearer(reviewer, "operator"))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		interestHandler(owner).ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("contact recovery status=%d", w.Code)
		}
		if e := independent.QueryRowContext(ctx, query).Scan(&id, &recovered); e != nil || !recovered.Valid || !recovered.Time.Equal(after.Time) {
			t.Fatalf("contact receipt changed: %v", e)
		}
		t.Log("CAPTAIN_MUTATION_AUTHORITY_PASS real_identity_logout=true precommit_effects=0 postcommit_recovery=3 exact_audit=true")
	})
	t.Logf("PASS real Identity HTTP + real DSH HTTP + PostgreSQL owner readback: Captain actor=%s, current DSH standing=%s version=%d, audit=%d, Identity role=%d sessions=%d; synthetic only", customer, finalStatus, finalVersion, auditCount, roleCount, sessionsCount)
}

// Interpose only the timing of a real Identity observation; no synthetic
// authorization decision, stored event or acknowledgement is fabricated.
type timedIdentityObservation struct {
	*identityaccess.IdentitySessionHTTP
	at, calls int
	before    func(context.Context) error
	failure   error
}

func (i *timedIdentityObservation) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if i.calls == i.at {
		i.failure = i.before(ctx)
		if i.failure != nil {
			return identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable
		}
	}
	return i.IdentitySessionHTTP.ResolveCurrentSession(ctx, token)
}
