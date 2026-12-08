package storecaptain

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	"github.com/lib/pq"
)

func assertSQLState(t *testing.T, err error, want string) {
	t.Helper()
	var pqErr *pq.Error
	if !errors.As(err, &pqErr) || string(pqErr.Code) != want {
		t.Fatalf("expected SQLSTATE %s, got %v", want, err)
	}
}

func TestStoreCaptainMembershipRealPostgres(t *testing.T) {
	dsn := os.Getenv("BTHWANI_STORECAPTAIN_TEST_DATABASE_URL")
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || dsn == "" {
		t.Skip("NOT_RUN: requires isolated PostgreSQL 18 store-captain test stage")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()

	const schema = "dsh_test_storecaptain"
	baselineDir := os.Getenv("BTHWANI_DSH_BASELINE_DIR")
	if baselineDir == "" {
		baselineDir = filepath.Join("..", "..", "..", "database", "schema")
	}
	if err := ownerbootstrap.BootstrapFresh(ctx, db, schema, baselineDir); err != nil {
		t.Fatalf("BootstrapFresh: %v", err)
	}
	exec := func(q string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, strings.ReplaceAll(q, "__SCHEMA__", schema), args...); err != nil {
			t.Fatalf("fixture sql failed: %v", err)
		}
	}
	exec(`INSERT INTO __SCHEMA__.service_cities(id, active) VALUES ('sanaa', true)`)
	exec(`INSERT INTO __SCHEMA__.verticals(id, active) VALUES ('grocery', true)`)
	exec(`INSERT INTO __SCHEMA__.stores(id, owner_actor_id, city_id, vertical_id, relation, name)
		VALUES ('store-a', 'merchant-1', 'sanaa', 'grocery', 'MARKETPLACE', 'متجر أ'),
		       ('store-b', 'merchant-2', 'sanaa', 'grocery', 'DIRECT', 'متجر ب')`)
	exec(`INSERT INTO __SCHEMA__.captain_standing(actor_id, status, version, changed_by_actor, change_reason) VALUES
		('captain-revoked', 'REVOKED', 2, 'operator-1', 'safety violation')`)

	store, err := NewStore(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	future := time.Now().Add(24 * time.Hour).UTC()

	// 1. Unsafe platform standing (REVOKED) cannot be bypassed through Store affiliation; foreign Merchant rejected.
	if _, err := store.Invite(ctx, "inv-foreign-1", "store-a", "captain-local-1", "merchant-2", "op-inv-for1", "Ali", future); err == nil {
		t.Fatal("foreign merchant invited captain to store-a")
	} else {
		assertSQLState(t, err, "42501")
	}
	if _, err := store.Invite(ctx, "inv-revoked-1", "store-a", "captain-revoked", "merchant-1", "op-inv-rev1", "Ali", future); err == nil {
		t.Fatal("revoked captain was invited to store")
	} else {
		assertSQLState(t, err, "23514")
	}

	// 2. Captain without public-pool standing may hold separate memberships at multiple Stores!
	if res, err := store.Invite(ctx, "inv-storeA-1", "store-a", "captain-local-1", "merchant-1", "op-inv-A01", "كابتن أحمد", future); err != nil || res != "INVITED" {
		t.Fatalf("invite store-a: %s %v", res, err)
	}
	if res, err := store.Invite(ctx, "inv-storeA-1", "store-a", "captain-local-1", "merchant-1", "op-inv-A01", "كابتن أحمد", future); err != nil || res != "REPLAYED" {
		t.Fatalf("invite store-a replay: %s %v", res, err)
	}
	// Duplicate open invitation for same (store, captain) is rejected.
	if _, err := store.Invite(ctx, "inv-storeA-2", "store-a", "captain-local-1", "merchant-1", "op-inv-A02", "كابتن أحمد", future); err == nil {
		t.Fatal("duplicate open invitation admitted")
	} else {
		assertSQLState(t, err, "23505")
	}
	// Invitation alone grants NO active membership.
	if list, err := store.ListActiveMembershipsForCaptain(ctx, "captain-local-1"); err != nil || len(list) != 0 {
		t.Fatalf("invitation granted membership prematurely: %+v %v", list, err)
	}
	// Foreign Captain cannot accept or decline.
	if _, err := store.AcceptInvitation(ctx, "inv-storeA-1", "captain-other", "op-acc-wrong"); err == nil {
		t.Fatal("wrong captain accepted invitation")
	} else {
		assertSQLState(t, err, "42501")
	}
	if res, err := store.AcceptInvitation(ctx, "inv-storeA-1", "captain-local-1", "op-acc-A01"); err != nil || res != "ACCEPTED" {
		t.Fatalf("accept store-a: %s %v", res, err)
	}
	if res, err := store.AcceptInvitation(ctx, "inv-storeA-1", "captain-local-1", "op-acc-A01"); err != nil || res != "REPLAYED" {
		t.Fatalf("accept store-a replay: %s %v", res, err)
	}

	// Second Store membership for the same Captain succeeds independently.
	if res, err := store.Invite(ctx, "inv-storeB-1", "store-b", "captain-local-1", "merchant-2", "op-inv-B01", "أحمد", future); err != nil || res != "INVITED" {
		t.Fatalf("invite store-b: %s %v", res, err)
	}
	if res, err := store.AcceptInvitation(ctx, "inv-storeB-1", "captain-local-1", "op-acc-B01"); err != nil || res != "ACCEPTED" {
		t.Fatalf("accept store-b: %s %v", res, err)
	}
	list, err := store.ListActiveMembershipsForCaptain(ctx, "captain-local-1")
	if err != nil || len(list) != 2 || list[0].StoreID != "store-a" || list[1].StoreID != "store-b" {
		t.Fatalf("expected 2 independent store memberships, got %+v %v", list, err)
	}

	// 3. Versioned lifecycle: foreign Merchant rejected; suspend (v1->v2), stale version rejected, restore (v2->v3), Captain leave (v3->v4).
	if _, err := store.ChangeMembership(ctx, "store-a", "captain-local-1", 1, "SUSPENDED", "merchant-2", "op-susp-foreign", "cross-store attack"); err == nil {
		t.Fatal("foreign merchant suspended captain of store-a")
	} else {
		assertSQLState(t, err, "42501")
	}
	if res, err := store.ChangeMembership(ctx, "store-a", "captain-local-1", 1, "SUSPENDED", "merchant-1", "op-susp-A1", "temporary pause"); err != nil || res != "SUSPENDED" {
		t.Fatalf("suspend store-a: %s %v", res, err)
	}
	if _, err := store.ChangeMembership(ctx, "store-a", "captain-local-1", 1, "ACTIVE", "merchant-1", "op-stale-A1", "stale restore"); err == nil {
		t.Fatal("stale version restore admitted")
	} else {
		assertSQLState(t, err, "23514")
	}
	if res, err := store.ChangeMembership(ctx, "store-a", "captain-local-1", 2, "ACTIVE", "merchant-1", "op-rest-A1", "restored"); err != nil || res != "ACTIVE" {
		t.Fatalf("restore store-a: %s %v", res, err)
	}
	// Non-captain cannot record LEFT.
	if _, err := store.ChangeMembership(ctx, "store-a", "captain-local-1", 3, "LEFT", "merchant-1", "op-left-bad", "forged leave"); err == nil {
		t.Fatal("merchant forged captain leave")
	} else {
		assertSQLState(t, err, "42501")
	}
	if res, err := store.ChangeMembership(ctx, "store-a", "captain-local-1", 3, "LEFT", "captain-local-1", "op-left-A1", "leaving store"); err != nil || res != "LEFT" {
		t.Fatalf("captain leave store-a: %s %v", res, err)
	}
	// LEFT cannot be silently restored without fresh invitation + acceptance.
	if _, err := store.ChangeMembership(ctx, "store-a", "captain-local-1", 4, "ACTIVE", "merchant-1", "op-rest-after-left", "silent restore"); err == nil {
		t.Fatal("silent restore after LEFT admitted")
	} else {
		assertSQLState(t, err, "23514")
	}
	// Fresh re-invitation + acceptance cleanly advances version to v5.
	if res, err := store.Invite(ctx, "inv-storeA-re1", "store-a", "captain-local-1", "merchant-1", "op-inv-Are1", "كابتن أحمد", future); err != nil || res != "INVITED" {
		t.Fatalf("re-invite after leave: %s %v", res, err)
	}
	if res, err := store.AcceptInvitation(ctx, "inv-storeA-re1", "captain-local-1", "op-acc-Are1"); err != nil || res != "ACCEPTED" {
		t.Fatalf("re-accept after leave: %s %v", res, err)
	}
	listAfter, err := store.ListActiveMembershipsForCaptain(ctx, "captain-local-1")
	if err != nil || len(listAfter) != 2 || listAfter[0].Version != 5 {
		t.Fatalf("expected re-activated v5 membership, got %+v %v", listAfter, err)
	}
}
