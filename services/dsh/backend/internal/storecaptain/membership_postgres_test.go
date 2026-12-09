package storecaptain

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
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

	// Fresh affiliation decisions must serialize with an existing standing
	// update, and with first creation of a standing row for a Store-only actor.
	t.Run("standing_fences_all_fresh_affiliation_decisions", func(t *testing.T) {
		exec(`INSERT INTO __SCHEMA__.captain_standing(actor_id,status,version,changed_by_actor,change_reason)
			VALUES ('captain-fenced','APPROVED',2,'operator-1','eligible')`)
		if _, err := store.Invite(ctx, "inv-fenced-A", "store-a", "captain-fenced", "merchant-1", "op-fenced-inv-A", "Ali", future); err != nil {
			t.Fatal(err)
		}
		if _, err := store.AcceptInvitation(ctx, "inv-fenced-A", "captain-fenced", "op-fenced-accept-A"); err != nil {
			t.Fatal(err)
		}
		if _, err := store.ChangeMembership(ctx, "store-a", "captain-fenced", 1, "SUSPENDED", "merchant-1", "op-fenced-pause-A", "pause"); err != nil {
			t.Fatal(err)
		}
		if _, err := store.Invite(ctx, "inv-fenced-B", "store-b", "captain-fenced", "merchant-2", "op-fenced-inv-B", "Ali", future); err != nil {
			t.Fatal(err)
		}
		assertFenced := func(t *testing.T, query string, args ...any) {
			t.Helper()
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			if _, err := tx.ExecContext(ctx, "SET LOCAL lock_timeout = '200ms'"); err != nil {
				t.Fatal(err)
			}
			var result string
			err = tx.QueryRowContext(ctx, strings.ReplaceAll(query, "__SCHEMA__", schema), args...).Scan(&result)
			assertSQLState(t, err, "55P03")
		}
		hold, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer hold.Rollback()
		if _, err := hold.ExecContext(ctx, "UPDATE "+schema+".captain_standing SET status='SUSPENDED',version=3 WHERE actor_id='captain-fenced'"); err != nil {
			t.Fatal(err)
		}
		t.Run("accept", func(t *testing.T) {
			assertFenced(t, "SELECT __SCHEMA__.decide_store_captain_invitation($1,$2,$3,$4)", "inv-fenced-B", "captain-fenced", "op-fenced-accept-B", "ACCEPTED")
		})
		t.Run("restore", func(t *testing.T) {
			assertFenced(t, "SELECT __SCHEMA__.change_store_captain_membership($1,$2,$3,$4,$5,$6,$7)", "store-a", "captain-fenced", 2, "ACTIVE", "merchant-1", "op-fenced-restore-A", "restore")
		})
		// A different actor has no committed standing row yet. The canonical
		// first insertion and a fresh invitation must still share a fence.
		if _, err := hold.ExecContext(ctx, "INSERT INTO "+schema+".captain_standing(actor_id,status,version,changed_by_actor,change_reason) VALUES ('captain-unborn','SUSPENDED',2,'operator-1','unsafe')"); err != nil {
			t.Fatal(err)
		}
		t.Run("invite_first_standing", func(t *testing.T) {
			assertFenced(t, "SELECT __SCHEMA__.invite_store_captain($1,$2,$3,$4,$5,$6,$7)", "inv-unborn-A", "store-a", "captain-unborn", "merchant-1", "op-unborn-inv-A", "Ali", future)
		})
		if err := hold.Commit(); err != nil {
			t.Fatal(err)
		}
		if _, err := store.AcceptInvitation(ctx, "inv-fenced-B", "captain-fenced", "op-fenced-accept-B"); err == nil {
			t.Fatal("suspended Captain accepted invitation")
		} else {
			assertSQLState(t, err, "23514")
		}
		if _, err := store.ChangeMembership(ctx, "store-a", "captain-fenced", 2, "ACTIVE", "merchant-1", "op-fenced-restore-A", "restore"); err == nil {
			t.Fatal("suspended Captain restored membership")
		} else {
			assertSQLState(t, err, "23514")
		}
		if _, err := store.Invite(ctx, "inv-unborn-A", "store-a", "captain-unborn", "merchant-1", "op-unborn-inv-A", "Ali", future); err == nil {
			t.Fatal("new unsafe standing admitted invitation")
		} else {
			assertSQLState(t, err, "23514")
		}
	})

	// The fence works in both directions without manufacturing an APPROVED
	// standing for a Store-only Captain.
	t.Run("first_standing_creation_waits_for_affiliation", func(t *testing.T) {
		hold, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer hold.Rollback()
		var outcome string
		if err := hold.QueryRowContext(ctx, "SELECT "+schema+".invite_store_captain($1,$2,$3,$4,$5,$6,$7)", "inv-first-affil", "store-a", "captain-first-affil", "merchant-1", "op-first-affil", "Ali", future).Scan(&outcome); err != nil || outcome != "INVITED" {
			t.Fatalf("fresh Store-only invitation: %s %v", outcome, err)
		}
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if _, err := tx.ExecContext(ctx, "SET LOCAL lock_timeout = '200ms'"); err != nil {
			t.Fatal(err)
		}
		_, err = tx.ExecContext(ctx, "INSERT INTO "+schema+".captain_standing(actor_id,status,changed_by_actor,change_reason) VALUES ('captain-first-affil','PENDING','captain-first-affil','application')")
		assertSQLState(t, err, "55P03")
		if err := tx.Rollback(); err != nil {
			t.Fatal(err)
		}
		if err := hold.Commit(); err != nil {
			t.Fatal(err)
		}
		exec(`INSERT INTO __SCHEMA__.captain_standing(actor_id,status,changed_by_actor,change_reason)
			VALUES ('captain-first-affil','PENDING','captain-first-affil','application')`)
		if res, err := store.AcceptInvitation(ctx, "inv-first-affil", "captain-first-affil", "op-first-accept"); err != nil || res != "ACCEPTED" {
			t.Fatalf("PENDING standing must not grant platform approval or deny safe affiliation: %s %v", res, err)
		}
		if _, err := db.ExecContext(ctx, "SELECT "+schema+".require_approved_platform_captain('captain-first-affil')"); err == nil {
			t.Fatal("Store affiliation granted platform approval")
		} else {
			assertSQLState(t, err, "23514")
		}
	})

	// Expiry is a durable owner fact, not a new command by the Captain.
	t.Run("expired_invitation_lifecycle", func(t *testing.T) {
		seedExpired := func(t *testing.T, id, actor, op string) {
			t.Helper()
			_, err := db.ExecContext(ctx, "INSERT INTO "+schema+".store_captain_invitations(invitation_id,store_id,captain_actor_id,invited_by_actor_id,operation_id,label_name,invited_at,expires_at) VALUES($1,'store-a',$2,'merchant-1',$3,'Ali',clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute')", id, actor, op)
			if err != nil {
				t.Fatal(err)
			}
		}
		assertExpired := func(t *testing.T, id string) {
			t.Helper()
			var outcome string
			var op, actor sql.NullString
			var validTime bool
			err := db.QueryRowContext(ctx, "SELECT o.outcome,o.operation_id,o.acting_actor_id,o.recorded_at >= i.expires_at FROM "+schema+".store_captain_invitation_outcomes o JOIN "+schema+".store_captain_invitations i USING(invitation_id) WHERE o.invitation_id=$1", id).Scan(&outcome, &op, &actor, &validTime)
			if err != nil || outcome != "EXPIRED" || op.Valid || actor.Valid || !validTime {
				t.Errorf("expiry fact %s: outcome=%q operation=%+v actor=%+v time=%t err=%v", id, outcome, op, actor, validTime, err)
			}
		}
		for _, kind := range []string{"accept", "decline", "renew"} {
			t.Run(kind, func(t *testing.T) {
				id, actor, op := "inv-expired-"+kind, "captain-expired-"+kind, "op-expired-"+kind
				seedExpired(t, id, actor, op)
				list, err := store.ListOpenInvitationsForCaptain(ctx, actor)
				if err != nil || len(list) != 0 {
					t.Fatalf("expired invitation presented: %+v %v", list, err)
				}
				if _, err := store.DeclineInvitation(ctx, id, "captain-foreign", "op-foreign-expiry"); err == nil {
					t.Fatal("foreign Captain resolved invitation")
				} else {
					assertSQLState(t, err, "42501")
				}
				switch kind {
				case "accept":
					if state, err := store.AcceptInvitation(ctx, id, actor, "op-expired-accept-attempt"); !errors.Is(err, errInvitationExpired) {
						t.Errorf("expired accept admitted: %s", state)
					}
				case "decline":
					if state, err := store.DeclineInvitation(ctx, id, actor, "op-expired-decline-attempt"); !errors.Is(err, errInvitationExpired) {
						t.Errorf("expired decline admitted: %s", state)
					}
				case "renew":
					if state, err := store.Invite(ctx, "inv-expired-renew-new", "store-a", actor, "merchant-1", "op-renew-new", "Ali", future); err != nil || state != "INVITED" {
						t.Fatalf("renew: %s %v", state, err)
					}
				}
				assertExpired(t, id)
				if _, err := store.DeclineInvitation(ctx, id, actor, "op-expired-repeat"); !errors.Is(err, errInvitationExpired) {
					t.Error("expired decision became fresh command")
				}
				assertExpired(t, id)
				if list, err := store.ListActiveMembershipsForCaptain(ctx, actor); err != nil || len(list) != 0 {
					t.Errorf("expiry granted membership: %+v %v", list, err)
				}
			})
		}
		t.Run("competing_http_decisions", func(t *testing.T) {
			const id = "inv-expired-http"
			const actor = "captain-expired-http"
			seedExpired(t, id, actor, "op-expired-http")
			type response struct {
				code int
				body string
			}
			out := make(chan response, 2)
			for _, decision := range []string{"accept", "decline"} {
				go func(decision string) {
					h := NewHTTPHandler(&stubVerifier{captainActor: actor, captainStatus: http.StatusOK}, store)
					req := httptest.NewRequest(http.MethodPost, "/v1/captains/me/store-invitations/"+id+"/"+decision, strings.NewReader(`{"operationId":"op-http-expired-`+decision+`"}`))
					req.Header.Set("Content-Type", "application/json")
					rec := httptest.NewRecorder()
					h.ServeHTTP(rec, req)
					out <- response{rec.Code, rec.Body.String()}
				}(decision)
			}
			for i := 0; i < 2; i++ {
				result := <-out
				if result.code != http.StatusConflict || !strings.Contains(result.body, `"error":"MEMBERSHIP_CONFLICT"`) {
					t.Errorf("expired HTTP decision: %d %s", result.code, result.body)
				}
			}
			assertExpired(t, id)
			var count int
			if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_captain_invitation_outcomes WHERE invitation_id=$1", id).Scan(&count); err != nil || count != 1 {
				t.Fatalf("expiry count=%d err=%v", count, err)
			}
		})
		// Historical valid decline replays after its deadline, but cannot
		// be replaced by a different command or converted to acceptance.
		seedExpired(t, "inv-expired-history", "captain-expired-history", "op-expired-history")
		exec(`INSERT INTO __SCHEMA__.store_captain_invitation_outcomes(invitation_id,outcome,operation_id,acting_actor_id,recorded_at)
		SELECT invitation_id,'DECLINED','op-history-decline',captain_actor_id,invited_at
		FROM __SCHEMA__.store_captain_invitations WHERE invitation_id='inv-expired-history'`)
		if state, err := store.DeclineInvitation(ctx, "inv-expired-history", "captain-expired-history", "op-history-decline"); err != nil || state != "REPLAYED" {
			t.Fatalf("historical replay: %s %v", state, err)
		}
		if _, err := store.AcceptInvitation(ctx, "inv-expired-history", "captain-expired-history", "op-history-decline"); err == nil {
			t.Fatal("historical refusal changed to accept")
		} else {
			assertSQLState(t, err, "23505")
		}
	})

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
