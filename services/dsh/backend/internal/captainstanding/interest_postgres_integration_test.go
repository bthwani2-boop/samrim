package captainstanding

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lib/pq"
)

// Only the same dedicated disposable session-02 PostgreSQL already admitted for
// Captain-standing tests. Never connects to retained project, remote or real data.
func TestCaptainInterestIsolatedPostgresDurability(t *testing.T) {
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" {
		t.Skip("NOT_RUN: isolated synthetic PostgreSQL not enabled")
	}
	dsn := os.Getenv("BTHWANI_CAPTAIN_TEST_DATABASE_URL")
	if dsn == "" {
		t.Fatal("dedicated synthetic PostgreSQL URL absent")
	}
	if !isolatedCaptainTestDSN(dsn, os.Getenv("BTHWANI_CAPTAIN_TEST_CONTAINER"), os.Getenv("PGHOSTADDR"), os.Getenv("PGSERVICE")) {
		t.Fatal("refusing any non-dedicated Captain PostgreSQL destination")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 35*time.Second)
	defer cancel()
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	suffix := make([]byte, 6)
	if _, err = rand.Read(suffix); err != nil {
		t.Fatal(err)
	}
	schema := "dsh_test_interest_" + hex.EncodeToString(suffix)
	escaped := pq.QuoteIdentifier(schema)
	testfixture.Fresh(t, ctx, db, "dsh", schema, filepath.Join("..", "..", "..", "database", "schema"))
	defer func() {
		cleanup, done := context.WithTimeout(context.Background(), 5*time.Second)
		defer done()
		if _, e := db.ExecContext(cleanup, "DROP SCHEMA "+escaped+" CASCADE"); e != nil {
			t.Errorf("failed to drop only test-owned synthetic schema: %v", e)
		}
	}()
	repo, err := NewPostgresInterestRepository(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	svc := NewInterestService(interestIdentity{allow: true}, repo)
	candidate := InterestSubmission{Name: "محمد أحمد", Phone: "771234567", City: "صنعاء", District: "التحرير",
		VehicleType: "MOTORCYCLE", PlateRegistered: boolPtr(true), PhoneType: "SMART"}
	if err = svc.Submit(ctx, candidate); err != nil {
		t.Fatal(err)
	}
	duplicate := candidate
	duplicate.Name = "اسم بديل"
	var results [5]error
	var wg sync.WaitGroup
	for i := range results {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			results[index] = svc.Submit(ctx, duplicate)
		}(i)
	}
	wg.Wait()
	for i, e := range results {
		if e != nil {
			t.Fatalf("duplicate %d failed: %v", i, e)
		}
	}
	// The public flow is not Identity admission; no standing row is created.
	reader, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	stored, err := NewPostgresInterestRepository(reader, schema)
	if err != nil {
		t.Fatal(err)
	}
	page, err := stored.List(ctx, InterestFilter{Limit: 20})
	if err != nil || len(page.Items) != 1 || page.Items[0].Name != candidate.Name ||
		page.Items[0].Phone != candidate.Phone || page.Items[0].Contacted {
		t.Fatalf("durable readback with dedupe: %+v %v", page, err)
	}
	_, err = NewInterestService(interestIdentity{allow: false}, repo).list(ctx, testfixture.Bearer("operator-test-token"), InterestFilter{Limit: 20}, "")
	if !errors.Is(err, ErrForbidden) {
		t.Fatalf("unpermitted operator could read personal data: %v", err)
	}
	entry, err := svc.markContacted(ctx, testfixture.Bearer("operator-test-token"), page.Items[0].ID, "")
	if err != nil || !entry.Contacted {
		t.Fatalf("mark contacted: %+v %v", entry, err)
	}
	again, err := svc.markContacted(ctx, testfixture.Bearer("operator-test-token"), page.Items[0].ID, "")
	if err != nil || !again.Contacted {
		t.Fatalf("repeat marking: %+v %v", again, err)
	}
	readback, err := stored.List(ctx, InterestFilter{Limit: 20, Contacted: boolPtr(true)})
	if err != nil || len(readback.Items) != 1 || !readback.Items[0].Contacted {
		t.Fatalf("independent durable post-contact readback: %+v %v", readback, err)
	}
	var contactedBy string
	if err = reader.QueryRowContext(ctx, "SELECT contacted_by_actor FROM "+escaped+".captain_interest WHERE id=$1",
		page.Items[0].ID).Scan(&contactedBy); err != nil || contactedBy != "operator-1" {
		t.Fatalf("contact actor audit not retained: %q %v", contactedBy, err)
	}

	// Exercise the actual HTTP envelope against the same isolated PostgreSQL,
	// including no Identity role grant and current operator-only read/mutation.
	handler := NewInterestHTTPHandler(NewInterestService(interestIdentity{allow: true}, repo))
	submission := strings.Replace(validInterestJSON, "771234567", "778888888", 1)
	accepted := interestCall(handler, http.MethodPost, CaptainInterestPath, submission, "")
	if accepted.Code != http.StatusAccepted || !strings.Contains(accepted.Body.String(), `"received":true`) {
		t.Fatalf("anonymous intake HTTP response: %d %s", accepted.Code, accepted.Body)
	}
	unauthorized := interestCall(handler, http.MethodGet, OperatorCaptainInterestPath, "", "")
	if unauthorized.Code != http.StatusUnauthorized {
		t.Fatalf("candidate private data accessible without bearer: %d", unauthorized.Code)
	}
	listed := interestCall(handler, http.MethodGet, OperatorCaptainInterestPath, "", "operator-test-token")
	if listed.Code != http.StatusOK {
		t.Fatalf("authorized operator HTTP read failed: %d %s", listed.Code, listed.Body)
	}
	var response InterestPage
	if err = json.Unmarshal(listed.Body.Bytes(), &response); err != nil || len(response.Items) != 2 {
		t.Fatalf("two persisted candidate HTTP rows expected: %+v %v", response, err)
	}
	var newID int64
	for _, item := range response.Items {
		if item.Phone == "778888888" {
			newID = item.ID
		}
	}
	if newID < 1 {
		t.Fatal("public form submission missing from owner-backed operator HTTP list")
	}
	marked := interestCall(handler, http.MethodPatch,
		OperatorCaptainInterestPath+"/"+strconv.FormatInt(newID, 10)+"/contact",
		`{"contacted":true}`, "operator-test-token")
	if marked.Code != http.StatusOK {
		t.Fatalf("authorized operator HTTP contact update failed: %d %s", marked.Code, marked.Body)
	}
	var persistentContact bool
	if err = reader.QueryRowContext(ctx,
		"SELECT contacted_at IS NOT NULL FROM "+escaped+".captain_interest WHERE id=$1", newID).
		Scan(&persistentContact); err != nil || !persistentContact {
		t.Fatalf("HTTP contact update missing from independent database readback: %t %v", persistentContact, err)
	}

	// Keep a temporary relation on the same pooled connection. It must never
	// substitute for a missing canonical owner relation or shadow a real one.
	reader.SetMaxOpenConns(1)
	if _, err = reader.ExecContext(ctx, "CREATE TEMP TABLE captain_interest AS SELECT * FROM "+escaped+".captain_interest"); err != nil {
		t.Fatal(err)
	}
	missing, err := NewPostgresInterestRepository(reader, schema+"_missing")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = missing.List(ctx, InterestFilter{Limit: 20}); !errors.Is(err, ErrOwnerUnavailable) {
		t.Fatalf("missing canonical schema resolved to a temporary table: %v", err)
	}
	third := candidate
	third.Phone = "773333333"
	if err = missing.Insert(ctx, third); !errors.Is(err, ErrUnknownResult) {
		t.Fatalf("missing canonical insert admitted: %v", err)
	}
	if _, err = missing.MarkContacted(ctx, newID, "operator-test-actor", context.Context.Err); !errors.Is(err, ErrOwnerUnavailable) {
		t.Fatalf("missing canonical update admitted: %v", err)
	}
	if _, err = reader.ExecContext(ctx, "DELETE FROM pg_temp.captain_interest"); err != nil {
		t.Fatal(err)
	}
	if _, err = stored.List(ctx, InterestFilter{Limit: 20}); !errors.Is(err, ErrOwnerUnavailable) {
		t.Fatalf("polluted owner read admitted: %v", err)
	}
	if err = stored.Insert(ctx, third); !errors.Is(err, ErrUnknownResult) {
		t.Fatalf("polluted owner insert admitted: %v", err)
	}
	if _, err = stored.MarkContacted(ctx, newID, "operator-test-actor", context.Context.Err); !errors.Is(err, ErrOwnerUnavailable) {
		t.Fatalf("polluted owner update admitted: %v", err)
	}
	var rejected int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+escaped+".captain_interest WHERE phone=$1", third.Phone).Scan(&rejected); err != nil || rejected != 0 {
		t.Fatalf("rejected insert persisted: %d %v", rejected, err)
	}
	clean, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer clean.Close()
	stored, err = NewPostgresInterestRepository(clean, schema)
	if err != nil {
		t.Fatal(err)
	}
	if err = stored.Insert(ctx, third); err != nil {
		t.Fatal(err)
	}
	canonical, err := stored.List(ctx, InterestFilter{Limit: 20})
	if err != nil || len(canonical.Items) != 3 || canonical.Items[0].Phone != third.Phone {
		t.Fatalf("temporary table shadowed owner relation: %+v %v", canonical, err)
	}
	if updated, e := stored.MarkContacted(ctx, canonical.Items[0].ID, "operator-test-actor", context.Context.Err); e != nil || !updated.Contacted {
		t.Fatalf("canonical contact update failed: %+v %v", updated, e)
	}
	var ownerCount, temporaryCount int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+escaped+".captain_interest WHERE phone=$1 AND contacted_by_actor=$2", third.Phone, "operator-test-actor").Scan(&ownerCount); err != nil || ownerCount != 1 {
		t.Fatalf("independent owner readback: %d %v", ownerCount, err)
	}
	if err = reader.QueryRowContext(ctx, "SELECT count(*) FROM pg_temp.captain_interest").Scan(&temporaryCount); err != nil || temporaryCount != 0 {
		t.Fatalf("temporary table unexpectedly mutated: %d %v", temporaryCount, err)
	}
	t.Run("authority-loss-durable", func(t *testing.T) {
		fourth := candidate
		fourth.Phone = "774444444"
		if e := repo.Insert(ctx, fourth); e != nil {
			t.Fatal(e)
		}
		page, e := stored.List(ctx, InterestFilter{Limit: 20})
		if e != nil || len(page.Items) != 4 || page.Items[0].Phone != fourth.Phone || page.Items[0].Contacted {
			t.Fatalf("authority transition fixture: %+v %v", page, e)
		}
		id := page.Items[0].ID
		operator := identityaccess.VerifiedActor{Subject: "operator-1", Role: identityaccess.OperatorRole}
		expectError := func(method, path, body string, status int, code string) {
			t.Helper()
			authority := &transitionAuthority{initial: operator, next: operator, revokePermission: true}
			if method == http.MethodPatch {
				authority.at = 3
			}
			res := interestCall(NewInterestHTTPHandler(NewInterestService(authority, repo)), method, path, body, "operator-test-token")
			if res.Code != status || strings.TrimSpace(res.Body.String()) != `{"error":"`+code+`"}` ||
				res.Header().Get("Cache-Control") != "no-store" || authority.resolves != authority.transitionAt() || authority.permissions != authority.transitionAt() {
				t.Fatalf("authority loss: %s %s status=%d body=%s resolutions=%d permissions=%d", method, path, res.Code, res.Body, authority.resolves, authority.permissions)
			}
		}
		expectError(http.MethodGet, OperatorCaptainInterestPath, "", http.StatusForbidden, "FORBIDDEN")
		path := OperatorCaptainInterestPath + "/" + strconv.FormatInt(id, 10) + "/contact"
		t.Run("authority-before-contact-commit", func(t *testing.T) {
			denied := &transitionAuthority{initial: operator, next: operator, revokePermission: true}
			res := interestCall(NewInterestHTTPHandler(NewInterestService(denied, repo)), http.MethodPatch, path, `{"contacted":true}`, "operator-test-token")
			if res.Code != http.StatusForbidden || denied.resolves != 2 || !strings.Contains(res.Body.String(), "FORBIDDEN") {
				t.Errorf("withdrawn contact: status=%d observations=%d", res.Code, denied.resolves)
			}
			var contacted bool
			if e := reader.QueryRowContext(ctx, "SELECT contacted_at IS NOT NULL FROM "+escaped+".captain_interest WHERE id=$1", id).Scan(&contacted); e != nil || contacted {
				t.Errorf("withdrawn contact committed: %v %v", contacted, e)
			}
		})
		expectError(http.MethodPatch, path, `{"contacted":true}`, http.StatusServiceUnavailable, "OPERATION_RESULT_UNKNOWN")
		var contactedAt, recoveredAt time.Time
		var contactedBy, recoveredBy string
		query := "SELECT contacted_at, contacted_by_actor FROM " + escaped + ".captain_interest WHERE id=$1"
		if e := reader.QueryRowContext(ctx, query, id).Scan(&contactedAt, &contactedBy); e != nil || contactedAt.IsZero() || contactedBy != operator.Subject {
			t.Fatalf("unknown contact result lost durable state: %v %q %v", contactedAt, contactedBy, e)
		}
		res := interestCall(handler, http.MethodPatch, path, `{"contacted":true}`, "operator-test-token")
		if res.Code != http.StatusOK {
			t.Fatalf("authorized contact recovery: %d %s", res.Code, res.Body)
		}
		if e := reader.QueryRowContext(ctx, query, id).Scan(&recoveredAt, &recoveredBy); e != nil || !recoveredAt.Equal(contactedAt) || recoveredBy != contactedBy {
			t.Fatalf("recovery changed first contact: %v %q %v", recoveredAt, recoveredBy, e)
		}
	})
	t.Run("exact-interest-identity", func(t *testing.T) {
		const max int64 = 9007199254740991
		// This sequence belongs solely to the disposable fixture.
		if _, e := db.ExecContext(ctx, "ALTER TABLE "+escaped+".captain_interest ALTER COLUMN id RESTART WITH 9007199254740990"); e != nil {
			t.Fatal(e)
		}
		for _, phone := range []string{"775555555", "776666666"} {
			entry := candidate
			entry.Phone = phone
			if e := repo.Insert(ctx, entry); e != nil {
				t.Fatal(e)
			}
		}
		page, e := stored.List(ctx, InterestFilter{Limit: 1})
		if e != nil || len(page.Items) != 1 || page.Items[0].ID != max || page.NextCursor != "9007199254740991" {
			t.Fatalf("last exact page: %#v %v", page, e)
		}
		page, e = stored.List(ctx, InterestFilter{Limit: 1, BeforeID: max})
		if e != nil || len(page.Items) != 1 || page.Items[0].ID != max-1 {
			t.Fatalf("exact continuation: %#v %v", page, e)
		}
		if _, e = stored.MarkContacted(ctx, max+1, "operator-1", context.Context.Err); !errors.Is(e, ErrInvalidChange) {
			t.Fatalf("unsafe contact: %v", e)
		}
		row, e := stored.MarkContacted(ctx, max, "operator-1", context.Context.Err)
		if e != nil || row.ID != max || !row.Contacted {
			t.Fatalf("exact contact: %#v %v", row, e)
		}
		if _, e = db.ExecContext(ctx, "UPDATE "+escaped+".captain_interest SET id=9007199254740992 WHERE id=9007199254740991"); e == nil {
			t.Fatal("unsafe explicit id update committed")
		}
		excess := candidate
		excess.Phone = "779999999"
		if e = repo.Insert(ctx, excess); e == nil {
			t.Fatal("exhausted sequence allocated an unsafe id")
		}
		var persisted int
		if e = reader.QueryRowContext(ctx, "SELECT count(*) FROM "+escaped+".captain_interest WHERE id > $1 OR phone=$2", max, excess.Phone).Scan(&persisted); e != nil || persisted != 0 {
			t.Fatalf("unsafe durable rows: %d %v", persisted, e)
		}
	})
}
func boolPtr(v bool) *bool { return &v }
