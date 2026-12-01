package captainstanding

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/notifications"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Runs only against session-02's explicitly isolated, disposable PostgreSQL.
// It never accepts the project's retained Docker DB, protected schemas, or
// a remote or production-like DSN. No tests use developer real accounts.
func TestCaptainStandingRealPostgresOwnerLifecycle(t *testing.T) {
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" {
		t.Skip("NOT_RUN: dedicated isolated Captain PostgreSQL test not enabled")
	}
	dsn := os.Getenv("BTHWANI_CAPTAIN_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("dedicated isolated Captain PostgreSQL URL not configured")
	}
	if !isolatedCaptainTestDSN(dsn, os.Getenv("BTHWANI_CAPTAIN_TEST_CONTAINER"),
		os.Getenv("PGHOSTADDR")) {
		t.Fatal("refusing any database other than dedicated ephemeral session-02 PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(8)
	if err = db.PingContext(ctx); err != nil {
		t.Fatal(err)
	}
	var databaseName string
	if err = db.QueryRowContext(ctx, "SELECT current_database()").Scan(&databaseName); err != nil || databaseName != "refoundation_captain_agent02" {
		t.Fatal("dedicated disposable database identity not confirmed")
	}
	random := make([]byte, 5)
	if _, err = rand.Read(random); err != nil {
		t.Fatal(err)
	}
	schema := "dsh_test_captain_s02_" + hex.EncodeToString(random)
	testfixture.Fresh(t, ctx, db, "dsh", schema, filepath.Join("..", "..", "..", "database", "schema"))
	repo, err := NewPostgresRepository(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	identity := &fakeIdentity{actor: Actor{ID: "captain-approved-s02", Role: "customer"}}
	svc := NewService(identity, repo)
	pending, err := svc.Apply(ctx, "verified-customer-opaque")
	if err != nil || pending.Status != Pending || pending.Version != 1 {
		t.Fatalf("application: %+v %v", pending, err)
	}
	again, err := svc.Apply(ctx, "verified-customer-opaque")
	if err != nil || again != pending {
		t.Fatalf("application replay: %+v %v", again, err)
	}
	if _, err = svc.ReadSelf(ctx, "verified-customer-opaque", "customer"); !errors.Is(err, ErrNotEligible) {
		t.Fatalf("pending Captain got privilege: %v", err)
	}
	identity.actor = Actor{ID: "operations-reviewer-s02", Role: "operator"}
	approve := Change{ActorID: pending.ActorID, Status: Approved, ExpectedVersion: 1,
		OperationID: "captain-approve-001", Reason: "synthetic reviewed onboarding"}
	if _, err = svc.Change(ctx, "operator-opaque", approve); !errors.Is(err, ErrForbidden) {
		t.Fatalf("operator role without operations permission approved: %v", err)
	}
	identity.allow = true
	approved, err := svc.Change(ctx, "operator-opaque", approve)
	if err != nil || approved.Status != Approved || approved.Version != 2 {
		t.Fatalf("review: %+v %v", approved, err)
	}
	replay, err := svc.Change(ctx, "operator-opaque", approve)
	if err != nil || replay != approved {
		t.Fatalf("approval idempotent replay: %+v %v", replay, err)
	}
	changed := approve
	changed.Reason = "conflicting operator request"
	if _, err = svc.Change(ctx, "operator-opaque", changed); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("reused key with other payload accepted: %v", err)
	}
	suspend := Change{ActorID: pending.ActorID, Status: Suspended, ExpectedVersion: 2,
		OperationID: "captain-suspend-001", Reason: "synthetic test suspension"}
	stopped, err := svc.Change(ctx, "operator-opaque", suspend)
	if err != nil || stopped.Status != Suspended || stopped.Version != 3 {
		t.Fatalf("suspension: %+v %v", stopped, err)
	}
	oldReplay, err := svc.Change(ctx, "operator-opaque", approve)
	if err != nil || oldReplay != approved {
		t.Fatalf("old replay returned newer status: %+v %v", oldReplay, err)
	}
	identity.actor = Actor{ID: pending.ActorID, Role: "captain"}
	if _, err = svc.ReadSelf(ctx, "captain-role-opaque", "captain"); !errors.Is(err, ErrNotEligible) {
		t.Fatalf("suspended captain still had DSH operational access: %v", err)
	}
	independent, e := sql.Open("postgres", dsn)
	if e != nil {
		t.Fatal(e)
	}
	defer independent.Close()
	independentRepo, e := NewPostgresRepository(independent, schema)
	if e != nil {
		t.Fatal(e)
	}
	durable, e := independentRepo.Read(ctx, pending.ActorID)
	if e != nil || durable != stopped {
		t.Fatalf("independent PostgreSQL readback: %+v %v", durable, e)
	}
	var auditCount, commandsCount int
	queryBase := fmt.Sprintf("%s.", schema)
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+queryBase+"captain_standing_audit WHERE actor_id=$1", pending.ActorID).Scan(&auditCount); err != nil || auditCount != 2 {
		t.Fatalf("exactly-once audit: count=%d err=%v", auditCount, err)
	}
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+queryBase+"captain_standing_commands WHERE actor_id=$1", pending.ActorID).Scan(&commandsCount); err != nil || commandsCount != 2 {
		t.Fatalf("exactly-once command log: count=%d err=%v", commandsCount, err)
	}
	if _, err = db.ExecContext(ctx, "DELETE FROM "+queryBase+"captain_standing_audit WHERE actor_id=$1", pending.ActorID); err == nil {
		t.Fatal("immutable Captain audit deletion succeeded")
	}
	if _, err = db.ExecContext(ctx, "DELETE FROM "+queryBase+"captain_standing WHERE actor_id=$1", pending.ActorID); err == nil {
		t.Fatal("retained Captain standing was deleted")
	}

	identity.actor = Actor{ID: "operations-reviewer-s02", Role: "operator"}
	restore := Change{ActorID: pending.ActorID, Status: Approved, ExpectedVersion: 3,
		OperationID: "captain-restore-001", Reason: "synthetic suspension review completed"}
	identity.allow = false
	if _, err = svc.Change(ctx, "operator-opaque", restore); !errors.Is(err, ErrForbidden) {
		t.Fatalf("operator without operations permission reinstated a Captain: %v", err)
	}
	identity.allow = true
	stale := restore
	stale.ExpectedVersion = 2
	if _, err = svc.Change(ctx, "operator-opaque", stale); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("stale reinstatement accepted: %v", err)
	}
	restored, err := svc.Change(ctx, "operator-opaque", restore)
	if err != nil || restored.Status != Approved || restored.Version != 4 {
		t.Fatalf("reinstatement: %+v %v", restored, err)
	}
	if replay, err := svc.Change(ctx, "operator-opaque", restore); err != nil || replay != restored {
		t.Fatalf("reinstatement replay: %+v %v", replay, err)
	}
	if durable, err := independentRepo.Read(ctx, pending.ActorID); err != nil || durable != restored {
		t.Fatalf("independent reinstatement readback: %+v %v", durable, err)
	}
	var previous, next Status
	var reviewer, reason string
	err = independent.QueryRowContext(ctx, "SELECT previous_status,new_status,acting_actor_id,change_reason FROM "+
		queryBase+"captain_standing_audit WHERE actor_id=$1 AND version=$2",
		pending.ActorID, restored.Version).Scan(&previous, &next, &reviewer, &reason)
	if err != nil || previous != Suspended || next != Approved || reviewer != identity.actor.ID || reason != restore.Reason {
		t.Fatalf("invalid reinstatement audit: previous=%s next=%s reviewer=%s err=%v", previous, next, reviewer, err)
	}
	revoke := Change{ActorID: pending.ActorID, Status: Revoked, ExpectedVersion: 4,
		OperationID: "captain-revoke-001", Reason: "synthetic terminal revocation"}
	if _, err = svc.Change(ctx, "operator-opaque", revoke); err != nil {
		t.Fatalf("revocation after reinstatement: %v", err)
	}
	restore.ExpectedVersion = 5
	restore.OperationID = "captain-restore-002"
	if _, err = svc.Change(ctx, "operator-opaque", restore); !errors.Is(err, ErrVersionConflict) {
		t.Fatalf("revoked Captain could be reinstated: %v", err)
	}

	t.Run("exact revisions reserve safety transitions", func(t *testing.T) {
		const max int64 = 9007199254740991
		const subject = "captain-version-boundary"
		if _, e := db.ExecContext(ctx, "INSERT INTO "+queryBase+"captain_standing(actor_id,status,version,changed_by_actor,change_reason) VALUES ($1,'APPROVED',$2,'operations-reviewer-s02','synthetic numeric boundary')", subject, max-2); e != nil {
			t.Fatal(e)
		}
		for _, v := range []int64{max - 1, max, max + 1} {
			if _, e := db.ExecContext(ctx, "UPDATE "+queryBase+"captain_standing SET version=$2 WHERE actor_id=$1", subject, v); e == nil {
				t.Fatalf("SQL admitted unsafe active revision %d", v)
			}
		}
		command := Change{ActorID: subject, Status: Suspended, ExpectedVersion: max - 2, OperationID: "boundary-suspend-01", Reason: "synthetic safety transition"}
		got, e := svc.Change(ctx, "operator-opaque", command)
		if e != nil || got.Version != max-1 || got.Status != Suspended {
			t.Fatalf("final suspension: %+v %v", got, e)
		}
		command.Status = Approved
		command.ExpectedVersion = max - 1
		command.OperationID = "boundary-restore-01"
		if _, e = svc.Change(ctx, "operator-opaque", command); !errors.Is(e, ErrInvalidChange) {
			t.Fatalf("unsafe restoration admitted: %v", e)
		}
		command.Status = Revoked
		command.OperationID = "boundary-revoke-01"
		got, e = svc.Change(ctx, "operator-opaque", command)
		if e != nil || got.Version != max || got.Status != Revoked {
			t.Fatalf("final revocation: %+v %v", got, e)
		}
		replay, e := svc.Change(ctx, "operator-opaque", command)
		if e != nil || replay != got {
			t.Fatalf("last revision replay: %+v %v", replay, e)
		}
		stored, e := independentRepo.Read(ctx, subject)
		if e != nil || stored != got {
			t.Fatalf("durable final revision: %+v %v", stored, e)
		}
		for _, table := range []string{"captain_standing_commands", "captain_standing_audit"} {
			var count int
			if e := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+queryBase+table+" WHERE actor_id=$1", subject).Scan(&count); e != nil || count != 2 {
				t.Fatalf("exactly two effects %s: %d %v", table, count, e)
			}
		}
	})
	inbox, err := notifications.NewRepository(independent, schema)
	if err != nil {
		t.Fatal(err)
	}
	page, err := inbox.List(ctx, pending.ActorID, "")
	if err != nil || page.UnreadCount != 4 || len(page.Items) != 4 || page.NextCursor != "" {
		t.Fatalf("durable notification intents: %+v %v", page, err)
	}
	expected := map[string]string{"captain-standing-2": "CAPTAIN_STANDING_APPROVED", "captain-standing-3": "CAPTAIN_STANDING_SUSPENDED", "captain-standing-4": "CAPTAIN_STANDING_APPROVED", "captain-standing-5": "CAPTAIN_STANDING_REVOKED"}
	for _, item := range page.Items {
		if expected[item.ID] != item.Kind || item.Read {
			t.Fatalf("unexpected event %+v", item)
		}
		delete(expected, item.ID)
	}
	if len(expected) != 0 {
		t.Fatal("missing event")
	}
	if _, err = inbox.MarkRead(ctx, "unrelated-recipient", "captain-standing-2"); !errors.Is(err, notifications.ErrNotFound) {
		t.Fatalf("foreign ack %v", err)
	}
	if _, err = inbox.List(ctx, "unrelated-recipient", "captain-standing-2"); !errors.Is(err, notifications.ErrInvalid) {
		t.Fatalf("foreign cursor %v", err)
	}
	var ackErrors [2]error
	var ackWG sync.WaitGroup
	for i := range ackErrors {
		ackWG.Add(1)
		go func(i int) {
			defer ackWG.Done()
			receipt, e := inbox.MarkRead(ctx, pending.ActorID, "captain-standing-2")
			if e == nil && (!receipt.Read || receipt.ActorID != pending.ActorID || receipt.ID != "captain-standing-2") {
				e = fmt.Errorf("invalid receipt %+v", receipt)
			}
			ackErrors[i] = e
		}(i)
	}
	ackWG.Wait()
	for _, e := range ackErrors {
		if e != nil {
			t.Fatal(e)
		}
	}
	page, err = inbox.List(ctx, pending.ActorID, "")
	if err != nil || page.UnreadCount != 3 || len(page.Items) != 4 {
		t.Fatalf("ack state %+v %v", page, err)
	}
	var first, second time.Time
	query := "SELECT read_at FROM " + queryBase + "actor_notifications WHERE recipient_actor_id=$1 AND event_id='captain-standing-2'"
	if err = independent.QueryRowContext(ctx, query, pending.ActorID).Scan(&first); err != nil {
		t.Fatal(err)
	}
	if _, err = inbox.MarkRead(ctx, pending.ActorID, "captain-standing-2"); err != nil {
		t.Fatal(err)
	}
	if err = independent.QueryRowContext(ctx, query, pending.ActorID).Scan(&second); err != nil || !second.Equal(first) {
		t.Fatalf("receipt rewritten %v", err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+queryBase+"actor_notifications SET read_at=NULL WHERE recipient_actor_id=$1 AND event_id='captain-standing-2'", pending.ActorID); err == nil {
		t.Fatal("ack rewrite accepted")
	}
	if _, err = db.ExecContext(ctx, "DELETE FROM "+queryBase+"actor_notifications WHERE recipient_actor_id=$1", pending.ActorID); err == nil {
		t.Fatal("intent deletion accepted")
	}
	paging, err := repo.Apply(ctx, "notification-paging-s02")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 22; i++ {
		status := Approved
		if i%2 == 1 {
			status = Suspended
		}
		if _, err = repo.Change(ctx, Change{ActorID: paging.ActorID, Status: status, ExpectedVersion: int64(i + 1), OperationID: fmt.Sprintf("notify-page-%03d", i), Reason: "synthetic pagination", ActingActorID: identity.actor.ID}); err != nil {
			t.Fatal(err)
		}
	}
	p1, err := inbox.List(ctx, paging.ActorID, "")
	if err != nil || len(p1.Items) != 20 || p1.UnreadCount != 22 || p1.NextCursor != p1.Items[19].ID {
		t.Fatalf("first page %+v %v", p1, err)
	}
	p2, err := inbox.List(ctx, paging.ActorID, p1.NextCursor)
	if err != nil || len(p2.Items) != 2 || p2.UnreadCount != 22 || p2.NextCursor != "" {
		t.Fatalf("second page %+v %v", p2, err)
	}
	seen := map[string]bool{}
	for _, item := range append(p1.Items, p2.Items...) {
		if seen[item.ID] {
			t.Fatal("duplicated event")
		}
		seen[item.ID] = true
	}

	racer, err := repo.Apply(ctx, "captain-race-s02")
	if err != nil || racer.Version != 1 {
		t.Fatalf("concurrency fixture: %+v %v", racer, err)
	}
	var result [2]error
	var wg sync.WaitGroup
	for i, status := range []Status{Approved, Suspended} {
		wg.Add(1)
		go func(index int, action Status) {
			defer wg.Done()
			_, result[index] = repo.Change(ctx, Change{
				ActorID: racer.ActorID, Status: action, ExpectedVersion: 1,
				OperationID: fmt.Sprintf("captain-race-%03d", index), Reason: "synthetic simultaneous review",
				ActingActorID: "operations-reviewer-s02",
			})
		}(i, status)
	}
	wg.Wait()
	success, conflict := 0, 0
	for _, e := range result {
		if e == nil {
			success++
		} else if errors.Is(e, ErrVersionConflict) {
			conflict++
		} else {
			t.Fatalf("unexpected concurrent owner error: %v", e)
		}
	}
	if success != 1 || conflict != 1 {
		t.Fatalf("concurrent writes not serialized: %+v", result)
	}
	var raceAudit int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+queryBase+"captain_standing_audit WHERE actor_id=$1", racer.ActorID).Scan(&raceAudit); err != nil || raceAudit != 1 {
		t.Fatalf("concurrent audit count=%d err=%v", raceAudit, err)
	}

	// The owner query and cursor must agree on the same byte order.
	ordered := []string{"order-A", "order-a", "order-aa", "order-z", "order-ت", "order-\ue000", "order-\U0001f600"}
	for i := len(ordered) - 1; i >= 0; i-- {
		if _, err := repo.Apply(ctx, ordered[i]); err != nil {
			t.Fatalf("keyset fixture: %v", err)
		}
	}
	cursor := ""
	for offset := 0; offset < len(ordered); {
		page, err := svc.ListForOperator(ctx, "operator-opaque", Pending, 2, cursor)
		if err != nil || len(page.Items) == 0 || len(page.Items) > 2 {
			t.Fatalf("keyset owner page: %+v %v", page, err)
		}
		for _, item := range page.Items {
			if offset >= len(ordered) || item.ActorID != ordered[offset] {
				t.Fatalf("keyset owner order at %d: %q", offset, item.ActorID)
			}
			offset++
		}
		if (offset < len(ordered)) != (page.NextCursor != "") {
			t.Fatalf("incorrect continuation at %d: %+v", offset, page)
		}
		cursor = page.NextCursor
	}
	t.Run("authority-loss-durable", func(t *testing.T) {
		customer := Actor{ID: "authority-loss-s02", Role: "customer"}
		operator := Actor{ID: "operations-reviewer-s02", Role: "operator"}
		expectError := func(method, path, body string, authority *transitionAuthority, status int, code string) {
			t.Helper()
			res := interestCall(NewHTTPHandler(NewService(authority, repo)), method, path, body, "synthetic-authority")
			if res.Code != status || strings.TrimSpace(res.Body.String()) != fmt.Sprintf("{\"error\":%q}", code) ||
				res.Header().Get("Cache-Control") != "no-store" || authority.resolves != 2 {
				t.Fatalf("authority loss: %s %s status=%d body=%s resolutions=%d", method, path, res.Code, res.Body, authority.resolves)
			}
		}
		expectError(http.MethodPost, CaptainApplicationPath, "", &transitionAuthority{initial: customer, nextError: ErrUnauthorized},
			http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN")
		persisted, e := independentRepo.Read(ctx, customer.ID)
		if e != nil || persisted.ActorID != customer.ID || persisted.Status != Pending || persisted.Version != 1 {
			t.Fatalf("unknown application result lost durable state: %+v %v", persisted, e)
		}
		expectError(http.MethodGet, CaptainApplicationPath, "", &transitionAuthority{initial: customer, nextError: ErrUnauthorized},
			http.StatusUnauthorized, "UNAUTHORIZED")
		path := OperatorCaptainsPath + "/" + customer.ID + "/standing"
		for _, readPath := range []string{OperatorCaptainsPath + "?status=PENDING", path} {
			expectError(http.MethodGet, readPath, "", &transitionAuthority{initial: operator, next: operator, revokePermission: true},
				http.StatusForbidden, "FORBIDDEN")
		}
		body := `{"status":"APPROVED","expectedVersion":1,"operationId":"authority-decision-001","reason":"synthetic authority transition"}`
		expectError(http.MethodPatch, path, body, &transitionAuthority{initial: operator, next: operator, revokePermission: true},
			http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN")
		persisted, e = independentRepo.Read(ctx, customer.ID)
		if e != nil || persisted.ActorID != customer.ID || persisted.Status != Approved || persisted.Version != 2 {
			t.Fatalf("unknown decision result lost durable state: %+v %v", persisted, e)
		}
		stable := NewHTTPHandler(NewService(&fakeIdentity{actor: operator, allow: true}, repo))
		res := interestCall(stable, http.MethodPatch, path, body, "synthetic-authority")
		var recovered Standing
		if res.Code != http.StatusOK || json.Unmarshal(res.Body.Bytes(), &recovered) != nil || recovered != persisted {
			t.Fatalf("idempotent recovery: %d %s", res.Code, res.Body)
		}
		for _, relation := range []string{"captain_standing_audit", "captain_standing_commands"} {
			var count int
			if e := independent.QueryRowContext(ctx, "SELECT count(*) FROM "+queryBase+relation+" WHERE actor_id=$1", customer.ID).Scan(&count); e != nil || count != 1 {
				t.Fatalf("recovery duplicated %s: %d %v", relation, count, e)
			}
		}
		expectError(http.MethodGet, CaptainEligibilityPath, "", &transitionAuthority{initial: customer, nextError: ErrUnauthorized},
			http.StatusUnauthorized, "UNAUTHORIZED")
		captain := Actor{ID: customer.ID, Role: "captain"}
		expectError(http.MethodGet, CaptainStandingPath, "", &transitionAuthority{initial: captain, nextError: ErrUnauthorized},
			http.StatusUnauthorized, "UNAUTHORIZED")
	})
}

// isolatedCaptainTestDSN validates the actual endpoint selected by lib/pq.
// A URL's host alone is insufficient: lib/pq also accepts PGHOSTADDR and
// hostaddr, which may override its network destination. Reject all ambient
// address overrides and unexpected connection options before any SQL executes.
func isolatedCaptainTestDSN(raw, testContainer, pgHostAddr string) bool {
	if pgHostAddr != "" {
		return false
	}
	uri, err := url.Parse(raw)
	if err != nil || uri == nil || uri.Scheme != "postgres" ||
		uri.User == nil || uri.User.Username() != "bt_cap_s02" ||
		uri.Path != "/refoundation_captain_agent02" ||
		uri.Fragment != "" || uri.Opaque != "" {
		return false
	}
	password, hasPassword := uri.User.Password()
	if !hasPassword || password == "" || uri.Host != "127.0.0.1:5432" ||
		testContainer != "bthwani-session02-captain-pg" {
		return false
	}
	params, err := url.ParseQuery(uri.RawQuery)
	if err != nil {
		return false
	}
	// Refuse hostaddr (including duplicate or encoded forms), service and
	// options so a validated URI cannot secretly switch host or search path.
	return len(params) == 1 && len(params["sslmode"]) == 1 &&
		params.Get("sslmode") == "disable"
}

func TestCaptainIsolatedPostgresRejectsRedirectedConnection(t *testing.T) {
	base := "postgres://bt_cap_s02:synthetic-only@127.0.0.1:5432/refoundation_captain_agent02?sslmode=disable"
	for _, tc := range []struct {
		name, dsn, container, hostaddr string
		ok                             bool
	}{
		{"isolated loopback", base, "bthwani-session02-captain-pg", "", true},
		{"ambient remote PGHOSTADDR", base, "bthwani-session02-captain-pg", "198.51.100.25", false},
		{"ambient local PGHOSTADDR also refused", base, "bthwani-session02-captain-pg", "127.0.0.1", false},
		{"DSN remote hostaddr", base + "&hostaddr=198.51.100.25", "bthwani-session02-captain-pg", "", false},
		{"DSN encoded hostaddr", base + "&host%61ddr=198.51.100.25", "bthwani-session02-captain-pg", "", false},
		{"DSN local hostaddr also refused", base + "&hostaddr=127.0.0.1", "bthwani-session02-captain-pg", "", false},
		{"DSN service override", base + "&service=external", "bthwani-session02-captain-pg", "", false},
		{"DSN unexpected options", base + "&options=-csearch_path%3Dpublic", "bthwani-session02-captain-pg", "", false},
		{"host changed", "postgres://bt_cap_s02:synthetic-only@192.0.2.9:5432/refoundation_captain_agent02?sslmode=disable", "bthwani-session02-captain-pg", "", false},
		{"container identity wrong", base, "another-container", "", false},
		{"bad parse", "%zz", "bthwani-session02-captain-pg", "", false},
		{"duplicate sslmode", base + "&sslmode=disable", "bthwani-session02-captain-pg", "", false},
		{"malformed query", base + "&%zz=x", "bthwani-session02-captain-pg", "", false},
		{"missing password", "postgres://bt_cap_s02@127.0.0.1:5432/refoundation_captain_agent02?sslmode=disable", "bthwani-session02-captain-pg", "", false},
		{"unadmitted host port", "postgres://bt_cap_s02:synthetic-only@127.0.0.1:35327/refoundation_captain_agent02?sslmode=disable", "", "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := isolatedCaptainTestDSN(tc.dsn, tc.container, tc.hostaddr); got != tc.ok {
				t.Fatalf("safe isolated connection=%t; want %t", got, tc.ok)
			}
		})
	}
}
