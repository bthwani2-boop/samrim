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
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" ||
		os.Getenv("BTHWANI_CAPTAIN_TEST_CONTAINER") != "bthwani-session02-captain-pg" {
		t.Fatal("refusing joined test without named disposable test namespace")
	}
	if _, err := os.Stat("/.dockerenv"); err != nil {
		t.Fatal("joined test requires isolated Docker")
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp != 0 && iface.Flags&net.FlagLoopback == 0 {
			t.Fatal("joined test requires network-none container")
		}
	}
	dsn := os.Getenv("BTHWANI_CAPTAIN_TEST_DATABASE_URL")
	u, err := url.Parse(dsn)
	if err != nil || !isolatedCaptainTestDSN(dsn, os.Getenv("BTHWANI_CAPTAIN_TEST_CONTAINER"), os.Getenv("PGHOSTADDR")) || u.Scheme != "postgres" || u.Host != "127.0.0.1:5432" ||
		u.Path != "/refoundation_captain_agent02" || u.User == nil ||
		u.User.Username() != "bt_cap_s02" || u.Query().Get("sslmode") != "disable" {
		t.Fatal("joined Captain test must not access any retained or networked database")
	}
	password, hasPassword := u.User.Password()
	if !hasPassword || password == "" {
		t.Fatal("disposable postgres password missing")
	}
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
	if err = db.PingContext(ctx); err != nil {
		t.Fatal(err)
	}
	var databaseName string
	if err = db.QueryRowContext(ctx, "SELECT current_database()").Scan(&databaseName); err != nil ||
		databaseName != "refoundation_captain_agent02" {
		t.Fatal("database provenance mismatch")
	}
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
		"REF_POSTGRES_USER=bt_cap_s02",
		"REF_POSTGRES_PASSWORD="+password,
		"REF_POSTGRES_DB=refoundation_captain_agent02",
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
	refreshed := send("POST", resume, customerBearer, "", 200)
	if len(refreshed.AccessToken) != 43 || refreshed.AccessToken == captain {
		t.Fatal("Captain re-entry did not rotate credential")
	}
	send("GET", identityURL+"/v1/sessions/current", captain, "", 401)
	send("GET", inboxPath, captain, "", 401)
	send("GET", dshURL+"/v1/captains/me/standing", refreshed.AccessToken, "", 200)

	suspension := `{"status":"SUSPENDED","expectedVersion":2,"operationId":"cap-joined-suspend-01","reason":"synthetic suspension"}`
	stopped := send("PATCH", operatorStanding, operatorBearer, suspension, 200)
	if stopped.Status != "SUSPENDED" || stopped.Version != 3 {
		t.Fatalf("DSH suspension failed: %+v", stopped)
	}
	send("GET", dshURL+"/v1/captains/me/standing", refreshed.AccessToken, "", 403)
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
	var sessionsCount int
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+sessions+" WHERE actor_id=$1 AND role='captain'", customer).Scan(&sessionsCount); err != nil || sessionsCount != 2 {
		t.Fatalf("durable Identity Captain credentials count=%d err=%v", sessionsCount, err)
	}
	var revokedPermissions, revokedSessions int
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+permissions+" WHERE actor_id=$1 AND permission='operations' AND state='REVOKED'", operator).Scan(&revokedPermissions); err != nil || revokedPermissions != 1 {
		t.Fatal("revoked Operator permission not durable")
	}
	if err = independentIdentity.QueryRowContext(ctx, "SELECT count(*) FROM "+sessions+" WHERE actor_id=$1 AND role='operator' AND revoked_at IS NOT NULL", operator).Scan(&revokedSessions); err != nil || revokedSessions != 1 {
		t.Fatal("revoked Operator session not durable")
	}
	t.Logf("PASS real Identity HTTP + real DSH HTTP + PostgreSQL owner readback: Captain actor=%s, current DSH standing=%s version=%d, audit=%d, Identity role=%d sessions=%d; synthetic only", customer, finalStatus, finalVersion, auditCount, roleCount, sessionsCount)
}
