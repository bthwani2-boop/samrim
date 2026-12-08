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

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/dispatch"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerbootstrap"
	_ "github.com/lib/pq"
)

type postgresFulfillmentIdentity struct{}

func (postgresFulfillmentIdentity) actor(token string) identityaccess.VerifiedActor {
	switch token {
	case "captain-token":
		return identityaccess.VerifiedActor{Subject: "captain-http", Role: identityaccess.CaptainRole}
	case "merchant-token":
		return identityaccess.VerifiedActor{Subject: "merchant-http", Role: identityaccess.MerchantRole}
	default:
		return identityaccess.VerifiedActor{}
	}
}

func (i postgresFulfillmentIdentity) ResolveCurrentSession(_ context.Context, token string) (identityaccess.VerifiedActor, error) {
	actor := i.actor(token)
	if actor.Subject == "" {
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
		VALUES ('store-http', 'merchant-http', 'sanaa', 'grocery', 'MARKETPLACE', 'متجر اختبار')`)
	exec(`INSERT INTO __SCHEMA__.customer_carts(actor_id, store_id, version) VALUES ('customer-http', 'store-http', 1)`)
	exec(`INSERT INTO __SCHEMA__.captain_standing(actor_id, status, version, changed_by_actor, change_reason)
		VALUES ('captain-http', 'APPROVED', 2, 'operator-http', 'isolated HTTP proof')`)
	checkoutID := "checkout-0123456789abcdef0123456789abcdef"
	requestHash := sha256.Sum256([]byte(checkoutID))
	quotePayload := []byte(`{"totalYer":"750"}`)
	quoteDigest := sha256.Sum256(quotePayload)
	exec(`INSERT INTO __SCHEMA__.checkout_intents
		(checkout_id, operation_id, actor_id, store_id, cart_version, sales_channel, recipient_purpose, fulfillment_mode, request_hash)
		VALUES ($1,'operation-http-checkout','customer-http','store-http',1,'MARKETPLACE','SELF','BTHWANI_CAPTAIN',$2)`, checkoutID, requestHash[:])
	var orderID string
	if err := db.QueryRowContext(ctx, `INSERT INTO `+schema+`.orders
		(checkout_id, quote_version, quote_expires_at, agreement_version, cancellation_policy, quote_payload, quote_digest)
		VALUES ($1,1,clock_timestamp()+interval '1 hour',1,'OPERATIONS_ONLY',$2,$3)
		RETURNING order_id`, checkoutID, quotePayload, hex.EncodeToString(quoteDigest[:])).Scan(&orderID); err != nil {
		t.Fatalf("create confirmed order fixture: %v", err)
	}
	exec(`INSERT INTO __SCHEMA__.order_transitions(order_id, version, acting_actor_id, operation_id, action, stage)
		VALUES ($1,2,'merchant-http','operation-http-order-accept','ACCEPT','MERCHANT_ACCEPTED'),
		       ($1,3,'merchant-http','operation-http-prepare','START_PREPARATION','PREPARING'),
		       ($1,4,'merchant-http','operation-http-ready','MARK_READY','READY_FOR_DISPATCH')`, orderID)

	mux := http.NewServeMux()
	if err := mountCaptainFulfillmentRoutes(mux, db, schema, postgresFulfillmentIdentity{}); err != nil {
		t.Fatal(err)
	}
	if err := mountMerchantFulfillmentRoutes(mux, db, schema, postgresFulfillmentIdentity{}); err != nil {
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
	listed := call(http.MethodGet, "/v1/captains/me/dispatch-offers", "captain-token", "", http.StatusOK)
	if !strings.Contains(fmt.Sprint(listed["items"]), "offer-http-fulfillment") || strings.Contains(fmt.Sprint(listed["items"]), "fullAddress") {
		t.Fatalf("offer list missing expected coarse offer or exposed forbidden address: %v", listed)
	}
	call(http.MethodPost, "/v1/captains/me/dispatch-offers/offer-http-fulfillment/accept", "captain-token",
		`{"assignmentId":"assign-http-fulfillment","operationId":"operation-http-accept"}`, http.StatusOK)
	call(http.MethodPost, "/v1/stores/store-http/orders/"+orderID+"/handoff-confirmations", "merchant-token",
		`{"assignmentId":"assign-http-fulfillment","operationId":"operation-http-handoff","itemCount":1}`, http.StatusOK)
	call(http.MethodPost, "/v1/captains/me/assignments/assign-http-fulfillment/pickup", "captain-token",
		`{"operationId":"operation-http-pickup","proofDigest":"1111111111111111111111111111111111111111111111111111111111111111"}`, http.StatusOK)
	call(http.MethodPost, "/v1/captains/me/assignments/assign-http-fulfillment/delivery-outcome", "captain-token",
		`{"outcome":"DELIVERED","operationId":"operation-http-delivery","proofDigest":"2222222222222222222222222222222222222222222222222222222222222222","notes":"تم التسليم"}`, http.StatusOK)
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
