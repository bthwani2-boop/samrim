package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/captainstanding"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/dispatch"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	_ "github.com/lib/pq"
)

type postgresFulfillmentIdentity map[string]identityaccess.VerifiedActor

func (i postgresFulfillmentIdentity) ResolveCurrentSession(_ context.Context, token string) (identityaccess.VerifiedActor, error) {
	actor, ok := i[token]
	if !ok {
		return actor, identityaccess.ErrUnauthorized
	}
	return actor, nil
}

func (i postgresFulfillmentIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, _ string) (identityaccess.VerifiedActor, error) {
	return i.ResolveCurrentSession(context.Background(), token)
}

func (postgresFulfillmentIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	return identityaccess.ErrForbidden
}

func (postgresFulfillmentIdentity) RequireOperatorPermissions(context.Context, string, string, []string) error {
	return identityaccess.ErrForbidden
}

func TestFulfillmentRoutesJoinedPostgresHTTP(t *testing.T) {
	dsn := os.Getenv("BTHWANI_DISPATCH_TEST_DATABASE_URL")
	if os.Getenv("BTHWANI_ISOLATED_TEST_MODE") != "true" || dsn == "" {
		t.Skip("NOT_RUN: requires isolated PostgreSQL 18 fulfillment HTTP stage")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	const schema = "dsh_test_fulfillment_http"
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
			t.Fatalf("fixture SQL failed: %v", err)
		}
	}
	exec(`INSERT INTO __SCHEMA__.service_cities(id, active) VALUES ('sanaa', true)`)
	exec(`INSERT INTO __SCHEMA__.verticals(id, active) VALUES ('grocery', true)`)
	exec(`INSERT INTO __SCHEMA__.stores(id, owner_actor_id, city_id, vertical_id, relation, name)
		VALUES ('store-http', 'merchant-http', 'sanaa', 'grocery', 'MARKETPLACE', 'متجر اختبار'),
		       ('store-other', 'merchant-other', 'sanaa', 'grocery', 'MARKETPLACE', 'متجر آخر')`)
	exec(`INSERT INTO __SCHEMA__.customer_carts(actor_id, store_id, version) VALUES ('customer-http', 'store-http', 1)`)
	exec(`INSERT INTO __SCHEMA__.captain_standing(actor_id, status, version, changed_by_actor, change_reason)
		VALUES ('captain-http', 'APPROVED', 2, 'operator-http', 'isolated HTTP proof')`)
	seedOrder := func(hexSuffix, mode, readyStage string) string {
		t.Helper()
		cid := "checkout-" + hexSuffix
		rHash := sha256.Sum256([]byte(cid))
		qPayload := []byte(`{"totalYer":"750"}`)
		qDigest := sha256.Sum256(qPayload)
		exec(`INSERT INTO __SCHEMA__.checkout_intents
			(checkout_id, operation_id, actor_id, store_id, cart_version, sales_channel, recipient_purpose, fulfillment_mode, request_hash)
			VALUES ($1,$2,'customer-http','store-http',1,'MARKETPLACE','SELF',$3,$4)`, cid, "op-chk-"+hexSuffix[:8], mode, rHash[:])
		var oid string
		if err := db.QueryRowContext(ctx, `INSERT INTO `+schema+`.orders
			(checkout_id, quote_version, quote_expires_at, agreement_version, cancellation_policy, quote_payload, quote_digest)
			VALUES ($1,1,clock_timestamp()+interval '1 hour',1,'OPERATIONS_ONLY',$2,$3)
			RETURNING order_id`, cid, qPayload, hex.EncodeToString(qDigest[:])).Scan(&oid); err != nil {
			t.Fatalf("create confirmed order fixture: %v", err)
		}
		exec(`INSERT INTO __SCHEMA__.order_transitions(order_id, version, acting_actor_id, operation_id, action, stage)
			VALUES ($1,2,'merchant-http',$2,'ACCEPT','MERCHANT_ACCEPTED'),
			       ($1,3,'merchant-http',$3,'START_PREPARATION','PREPARING'),
			       ($1,4,'merchant-http',$4,'MARK_READY',$5)`,
			oid, "op-acc-"+hexSuffix[:8], "op-prp-"+hexSuffix[:8], "op-rdy-"+hexSuffix[:8], readyStage)
		return oid
	}
	orderID := seedOrder("0123456789abcdef0123456789abcdef", "BTHWANI_CAPTAIN", "READY_FOR_DISPATCH")
	pickupOrderID := seedOrder("fedcba9876543210fedcba9876543210", "CUSTOMER_PICKUP", "READY_FOR_PICKUP")

	captainToken := testfixture.Bearer("fulfillment-captain")
	merchantToken := testfixture.Bearer("fulfillment-merchant")
	foreignMerchantToken := testfixture.Bearer("fulfillment-foreign-merchant")
	identity := postgresFulfillmentIdentity{
		captainToken:         {Subject: "captain-http", Role: identityaccess.CaptainRole},
		merchantToken:        {Subject: "merchant-http", Role: identityaccess.MerchantRole},
		foreignMerchantToken: {Subject: "merchant-other", Role: identityaccess.MerchantRole},
	}
	mux := http.NewServeMux()
	if err := mountCaptainFulfillmentRoutes(mux, db, schema, identity); err != nil {
		t.Fatal(err)
	}
	if err := mountMerchantFulfillmentRoutes(mux, db, schema, identity); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(mux)
	defer server.Close()
	call := func(method, path, token, body string, want int) map[string]any {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, server.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var payload map[string]any
		if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
			t.Fatalf("decode %s %s: %v", method, path, err)
		}
		if resp.StatusCode != want {
			t.Fatalf("%s %s: status=%d want=%d payload=%v", method, path, resp.StatusCode, want, payload)
		}
		return payload
	}

	// Unauthorized access is rejected before the owner database is touched.
	call(http.MethodGet, "/v1/captains/me/dispatch-offers", "", "", http.StatusUnauthorized)
	// Seed one legitimate offer through the canonical DSH command, then exercise
	// listing and every subsequent Captain/Merchant transition over mounted HTTP.
	dispatchStore, err := dispatch.NewStore(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	if state, err := dispatchStore.IssueOffer(ctx, "offer-http-fulfillment", orderID, "captain-http", "batch-http", "Sana'a - Hadda", time.Now().Add(5*time.Minute).UTC()); err != nil || state != "OFFERED" {
		t.Fatalf("seed canonical offer: state=%s err=%v", state, err)
	}
	listed := call(http.MethodGet, "/v1/captains/me/dispatch-offers", captainToken, "", http.StatusOK)
	if !strings.Contains(fmt.Sprint(listed["items"]), "offer-http-fulfillment") || strings.Contains(fmt.Sprint(listed["items"]), "fullAddress") {
		t.Fatalf("offer list missing expected coarse offer or exposed forbidden address: %v", listed)
	}
	call(http.MethodPost, "/v1/captains/me/dispatch-offers/offer-http-fulfillment/accept", captainToken,
		`{"assignmentId":"assign-http-fulfillment","operationId":"operation-http-accept"}`, http.StatusOK)
	// Foreign Merchant and mismatched Order ID are rejected before mutation.
	call(http.MethodPost, "/v1/stores/store-http/orders/"+orderID+"/handoff-confirmations", foreignMerchantToken,
		`{"assignmentId":"assign-http-fulfillment","operationId":"operation-http-handoff-bad","itemCount":1}`, http.StatusForbidden)
	call(http.MethodPost, "/v1/stores/store-http/orders/"+pickupOrderID+"/handoff-confirmations", merchantToken,
		`{"assignmentId":"assign-http-fulfillment","operationId":"operation-http-handoff-wrong-ord","itemCount":1}`, http.StatusConflict)
	// An already-issued Identity fixture remains valid while DSH changes
	// standing. The actual DSH standing repository must fence fresh custody.
	standingOwner, err := captainstanding.NewPostgresRepository(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	changeStanding := func(status captainstanding.Status, version int64, op string) {
		t.Helper()
		current, err := standingOwner.Change(ctx, captainstanding.Change{
			ActorID: "captain-http", Status: status, ExpectedVersion: version, OperationID: op,
			Reason: "isolated custody boundary", ActingActorID: "operator-http",
		}, func(context.Context) error { return nil })
		if err != nil || current.Status != status || current.Version != version+1 {
			t.Fatalf("canonical standing change: %+v %v", current, err)
		}
	}
	assertCount := func(table string, want int) {
		t.Helper()
		var count int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+"."+table+" WHERE assignment_id=$1", "assign-http-fulfillment").Scan(&count); err != nil || count != want {
			t.Fatalf("durable %s count=%d want=%d err=%v", table, count, want, err)
		}
	}
	changeStanding(captainstanding.Suspended, 2, "operation-standing-suspend-1")
	call(http.MethodPost, "/v1/stores/store-http/orders/"+orderID+"/handoff-confirmations", merchantToken,
		`{"assignmentId":"assign-http-fulfillment","operationId":"operation-http-handoff","itemCount":1}`, http.StatusConflict)
	assertCount("store_handoff_confirmations", 0)
	changeStanding(captainstanding.Approved, 3, "operation-standing-resume-1")
	handoff := call(http.MethodPost, "/v1/stores/store-http/orders/"+orderID+"/handoff-confirmations", merchantToken,
		`{"assignmentId":"assign-http-fulfillment","operationId":"operation-http-handoff","itemCount":1}`, http.StatusOK)
	if handoff["state"] != "HANDOFF_CONFIRMED" {
		t.Fatalf("unexpected handoff state: %v", handoff)
	}
	changeStanding(captainstanding.Suspended, 4, "operation-standing-suspend-2")
	replayedHandoff := call(http.MethodPost, "/v1/stores/store-http/orders/"+orderID+"/handoff-confirmations", merchantToken,
		`{"assignmentId":"assign-http-fulfillment","operationId":"operation-http-handoff","itemCount":1}`, http.StatusOK)
	if replayedHandoff["state"] != "REPLAYED" {
		t.Fatalf("historical handoff: %v", replayedHandoff)
	}
	call(http.MethodPost, "/v1/captains/me/assignments/assign-http-fulfillment/pickup", captainToken,
		`{"operationId":"operation-http-pickup","proofDigest":"1111111111111111111111111111111111111111111111111111111111111111"}`, http.StatusConflict)
	assertCount("captain_pickup_completions", 0)
	changeStanding(captainstanding.Approved, 5, "operation-standing-resume-2")
	pickup := call(http.MethodPost, "/v1/captains/me/assignments/assign-http-fulfillment/pickup", captainToken,
		`{"operationId":"operation-http-pickup","proofDigest":"1111111111111111111111111111111111111111111111111111111111111111"}`, http.StatusOK)
	if pickup["state"] != "PICKED_UP" {
		t.Fatalf("unexpected pickup state: %v", pickup)
	}
	changeStanding(captainstanding.Suspended, 6, "operation-standing-suspend-3")
	replayedPickup := call(http.MethodPost, "/v1/captains/me/assignments/assign-http-fulfillment/pickup", captainToken,
		`{"operationId":"operation-http-pickup","proofDigest":"1111111111111111111111111111111111111111111111111111111111111111"}`, http.StatusOK)
	if replayedPickup["state"] != "REPLAYED" {
		t.Fatalf("historical pickup: %v", replayedPickup)
	}
	assertCount("captain_pickup_completions", 1)
	// Existing custody is not erased by suspension; the admitted actor
	// remains responsible for its terminal outcome.
	delivery := call(http.MethodPost, "/v1/captains/me/assignments/assign-http-fulfillment/delivery-outcome", captainToken,
		`{"outcome":"DELIVERED","operationId":"operation-http-delivery","proofDigest":"2222222222222222222222222222222222222222222222222222222222222222","notes":"تم التسليم"}`, http.StatusOK)
	if delivery["state"] != "DELIVERED" {
		t.Fatalf("unexpected delivery state: %v", delivery)
	}
	changeStanding(captainstanding.Approved, 7, "operation-standing-resume-3")
	// Customer self-pickup: foreign Merchant rejected; owning Merchant succeeds + replays.
	call(http.MethodPost, "/v1/stores/store-http/orders/"+pickupOrderID+"/customer-pickup", foreignMerchantToken,
		`{"customerActorId":"customer-http","operationId":"operation-http-cp-bad","proofDigest":"3333333333333333333333333333333333333333333333333333333333333333"}`, http.StatusForbidden)
	custPickup := call(http.MethodPost, "/v1/stores/store-http/orders/"+pickupOrderID+"/customer-pickup", merchantToken,
		`{"customerActorId":"customer-http","operationId":"operation-http-cp","proofDigest":"3333333333333333333333333333333333333333333333333333333333333333"}`, http.StatusOK)
	if custPickup["state"] != "PICKED_UP_BY_CUSTOMER" {
		t.Fatalf("unexpected customer pickup state: %v", custPickup)
	}
	// Store-affiliated Captain membership HTTP lifecycle over real PostgreSQL:
	// foreign Merchant rejected; owning Merchant invites -> Captain accepts -> Merchant suspends -> Captain leaves.
	expiresAt := time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)
	call(http.MethodPost, "/v1/stores/store-http/captain-invitations", foreignMerchantToken,
		`{"invitationId":"inv-http-forb","captainActorId":"captain-http","operationId":"operation-inv-forb","labelName":"كابتن المتجر","expiresAt":"`+expiresAt+`"}`, http.StatusForbidden)
	invited := call(http.MethodPost, "/v1/stores/store-http/captain-invitations", merchantToken,
		`{"invitationId":"inv-http-0001","captainActorId":"captain-http","operationId":"operation-inv-0001","labelName":"كابتن المتجر","expiresAt":"`+expiresAt+`"}`, http.StatusOK)
	if invited["state"] != "INVITED" {
		t.Fatalf("unexpected invite state: %v", invited)
	}
	accepted := call(http.MethodPost, "/v1/captains/me/store-invitations/inv-http-0001/accept", captainToken,
		`{"operationId":"operation-acc-inv-1"}`, http.StatusOK)
	if accepted["state"] != "ACCEPTED" {
		t.Fatalf("unexpected accept invitation state: %v", accepted)
	}
	call(http.MethodPatch, "/v1/stores/store-http/captain-memberships/captain-http", foreignMerchantToken,
		`{"expectedVersion":1,"newStatus":"SUSPENDED","operationId":"operation-susp-forb","reason":"unauthorized"}`, http.StatusForbidden)
	suspended := call(http.MethodPatch, "/v1/stores/store-http/captain-memberships/captain-http", merchantToken,
		`{"expectedVersion":1,"newStatus":"SUSPENDED","operationId":"operation-susp-0001","reason":"temporary pause"}`, http.StatusOK)
	if suspended["state"] != "SUSPENDED" {
		t.Fatalf("unexpected suspend state: %v", suspended)
	}
	left := call(http.MethodPost, "/v1/captains/me/store-memberships/store-http/leave", captainToken,
		`{"expectedVersion":2,"operationId":"operation-leave-0001","reason":"leaving store"}`, http.StatusOK)
	if left["state"] != "LEFT" {
		t.Fatalf("unexpected leave state: %v", left)
	}
	var outcome string
	var assignmentCount, pickupCount int
	if err := db.QueryRowContext(ctx, `SELECT outcome.outcome,
		(SELECT count(*) FROM `+schema+`.delivery_assignments WHERE order_id=ord.order_id),
		(SELECT count(*) FROM `+schema+`.captain_pickup_completions WHERE order_id=ord.order_id)
		FROM `+schema+`.orders ord
		JOIN `+schema+`.order_delivery_outcomes outcome ON outcome.order_id=ord.order_id WHERE ord.order_id=$1`, orderID).Scan(&outcome, &assignmentCount, &pickupCount); err != nil {
		t.Fatalf("read durable joined result: %v", err)
	}
	if outcome != "DELIVERED" || assignmentCount != 1 || pickupCount != 1 {
		t.Fatalf("unexpected durable fulfillment state outcome=%s assignments=%d pickups=%d", outcome, assignmentCount, pickupCount)
	}
}
