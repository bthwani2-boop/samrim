package customercart

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/notifications"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/orders"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
	"github.com/lib/pq"
)

type orderProofIdentity func() (identityaccess.VerifiedActor, error)

func (resolve orderProofIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	return resolve()
}

type orderHTTPIdentity interface {
	ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error)
}

type orderBrowserProofIdentity struct {
	t                *testing.T
	resolve          orderProofIdentity
	operation, token string
}

func (i orderBrowserProofIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.t.Fatal("browser grant entered the native resolver")
	return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
}

func (i orderBrowserProofIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
	if token != i.token || operation != i.operation {
		i.t.Fatal("order read selected a different grant purpose")
	}
	return i.resolve()
}

// The fixture supplies only Identity decisions. All order scope, pagination,
// preparation history and post-read withdrawal use the real DSH database.
func orderReadProof(t *testing.T, resolve orderProofIdentity, operation string, browser bool) (orderHTTPIdentity, string) {
	size := 32
	if browser {
		size = 68
	}
	token := base64.RawURLEncoding.EncodeToString(make([]byte, size))
	if browser {
		return orderBrowserProofIdentity{t: t, resolve: resolve, operation: operation, token: token}, token
	}
	return resolve, token
}

type preparationOperationsIdentity struct {
	orderProofIdentity
	permission func() error
}

func (i preparationOperationsIdentity) RequireOperatorPermission(_ context.Context, _, actor, scope string) error {
	if actor != "order-proof-operator" || scope != "operations" {
		return identityaccess.ErrForbidden
	}
	return i.permission()
}

func verifyOrderDirectoryHTTP(t *testing.T, db *sql.DB, schema string, customer identityaccess.VerifiedActor) {
	t.Helper()
	for _, browser := range []bool{false, true} {
		t.Run(fmt.Sprintf("directory-browser-%t", browser), func(t *testing.T) {
			verifyOrderDirectoryHTTPTransport(t, db, schema, customer, browser)
		})
	}
}

func verifyOrderDirectoryHTTPTransport(t *testing.T, db *sql.DB, schema string, customer identityaccess.VerifiedActor, browser bool) {
	t.Helper()
	id := func(i int) string { return fmt.Sprintf("order-%032x", i) }
	read := func(actor identityaccess.VerifiedActor, after string, revoke bool, wantStatus int) (body struct {
		ActorID    string
		Orders     []struct{ OrderID, StoreID, ConfirmedAt string }
		NextCursor string
	}) {
		t.Helper()
		calls := 0
		identity, token := orderReadProof(t, func() (identityaccess.VerifiedActor, error) {
			calls++
			if revoke && calls > 1 {
				return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
			}
			return actor, nil
		}, "listCurrentCustomerOrders", browser)
		request := httptest.NewRequest(http.MethodGet, orders.CustomerDirectoryPath+after, nil)
		request.Header.Set("Authorization", "Bearer "+token)
		response := httptest.NewRecorder()
		orders.NewCustomerDirectoryHandler(db, schema, identity).ServeHTTP(response, request)
		if response.Code != wantStatus || response.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("directory: got %d %s, want %d", response.Code, response.Body, wantStatus)
		}
		if wantStatus == 200 {
			decoder := json.NewDecoder(response.Body)
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(&body); err != nil || body.ActorID != actor.Subject || body.Orders == nil || calls != 2 {
				t.Fatalf("directory projection %+v, verification calls %d, %v", body, calls, err)
			}
		}
		return body
	}
	first := read(customer, "", false, 200)
	if len(first.Orders) != 20 || first.NextCursor != id(5) {
		t.Fatalf("first page: %+v", first)
	}
	for index, row := range first.Orders {
		if row.OrderID != id(24-index) || row.StoreID != "store-a" || row.ConfirmedAt == "" {
			t.Fatalf("unexpected directory entry %+v at %d", row, index)
		}
	}
	second := read(customer, "?after="+first.NextCursor, false, 200)
	if len(second.Orders) != 4 || second.Orders[0].OrderID != id(4) || second.Orders[3].OrderID != id(1) || second.NextCursor != "" {
		t.Fatalf("last page: %+v", second)
	}
	foreign := identityaccess.VerifiedActor{Subject: "foreign-order-customer", Role: identityaccess.CustomerRole}
	if empty := read(foreign, "", false, 200); len(empty.Orders) != 0 {
		t.Fatalf("foreign Customer saw Orders: %+v", empty)
	}
	read(foreign, "?after="+id(21), false, 404)
	// A Customer subject equal to a Store ID never selects the Merchant predicate.
	storeNamedCustomer := identityaccess.VerifiedActor{Subject: "store-a", Role: identityaccess.CustomerRole}
	if empty := read(storeNamedCustomer, "", false, 200); len(empty.Orders) != 0 {
		t.Fatalf("Customer received Store-scoped Orders: %+v", empty)
	}
	read(storeNamedCustomer, "?after="+id(21), false, 404)
	read(customer, "?after="+id(25), false, 404)
	// A missing but syntactically admitted namespace must not fall back to
	// any relation visible through the pooled connection's default search path.
	request := httptest.NewRequest(http.MethodGet, orders.CustomerDirectoryPath, nil)
	identity, token := orderReadProof(t, func() (identityaccess.VerifiedActor, error) {
		return customer, nil
	}, "listCurrentCustomerOrders", browser)
	request.Header.Set("Authorization", "Bearer "+token)
	response := httptest.NewRecorder()
	orders.NewCustomerDirectoryHandler(db, "dsh_test_absent_order_schema", identity).ServeHTTP(response, request)
	if response.Code != 503 || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing directory namespace admitted: %d %s", response.Code, response.Body)
	}
	if again := read(customer, "", false, 200); !reflect.DeepEqual(first, again) {
		t.Fatalf("directory scope changed after namespace refusal: %+v", again)
	}
	read(customer, "?after="+id(21)+"&after="+id(20), false, 400)
	read(customer, "", true, 401)
	read(identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}, "", false, 403)
}

func verifyPreparationHTTP(t *testing.T, db *sql.DB, schema, orderID string, progress orders.Progress) {
	t.Helper()
	for _, browser := range []bool{false, true} {
		t.Run(fmt.Sprintf("preparation-browser-%t", browser), func(t *testing.T) {
			verifyPreparationHTTPTransport(t, db, schema, orderID, progress, browser)
		})
	}
}

func verifyPreparationHTTPTransport(t *testing.T, db *sql.DB, schema, orderID string, progress orders.Progress, browser bool) {
	t.Helper()
	customer := identityaccess.VerifiedActor{Subject: "order-proof-customer", Role: identityaccess.CustomerRole}
	merchant := identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}
	foreign := identityaccess.VerifiedActor{Subject: "foreign-order-customer", Role: identityaccess.CustomerRole}
	for _, tc := range []struct {
		name, store      string
		before, after    identityaccess.VerifiedActor
		revoke, transfer bool
		status           int
		code             string
	}{
		{"customer", "store-a", customer, customer, false, false, 200, ""},
		{"merchant", "store-a", merchant, merchant, false, false, 200, ""},
		{"foreign customer", "store-a", foreign, foreign, false, false, 404, "NOT_FOUND"},
		{"wrong Store", "store-b", merchant, merchant, false, false, 404, "NOT_FOUND"},
		{"customer wrong Store", "store-b", customer, customer, false, false, 404, "NOT_FOUND"},
		{"role changed during read", "store-a", customer, merchant, false, false, 401, "UNAUTHORIZED"},
		{"actor changed during read", "store-a", customer, foreign, false, false, 401, "UNAUTHORIZED"},
		{"revoked during out-of-scope read", "store-a", foreign, foreign, true, false, 401, "UNAUTHORIZED"},
		{"Store transferred during read", "store-a", merchant, merchant, false, true, 404, "NOT_FOUND"},
	} {
		if browser && tc.before.Role != identityaccess.CustomerRole {
			continue
		}
		if browser && tc.after.Role != identityaccess.CustomerRole {
			tc.status, tc.code = http.StatusForbidden, "FORBIDDEN"
		}
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			identity, token := orderReadProof(t, func() (identityaccess.VerifiedActor, error) {
				calls++
				if calls == 1 {
					return tc.before, nil
				}
				if tc.revoke {
					return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
				}
				if tc.transfer {
					update := "UPDATE " + pq.QuoteIdentifier(schema) + ".stores SET owner_actor_id=$1 WHERE id='store-a'"
					if _, err := db.ExecContext(t.Context(), update, "merchant-new"); err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() {
						if _, err := db.ExecContext(context.Background(), update, merchant.Subject); err != nil {
							t.Error(err)
						}
					})
				}
				return tc.after, nil
			}, "readOrderPreparation", browser)
			mux := http.NewServeMux()
			mux.Handle(orders.PreparationPath, orders.NewPreparationHandler(db, schema, identity))
			request := httptest.NewRequest(http.MethodGet, "/v1/stores/"+tc.store+"/orders/"+orderID+"/preparation", nil)
			request.Header.Set("Authorization", "Bearer "+token)
			response := httptest.NewRecorder()
			mux.ServeHTTP(response, request)
			if response.Code != tc.status || response.Header().Get("Cache-Control") != "no-store" || calls != 2 {
				t.Fatalf("preparation response %d %s, verification calls %d", response.Code, response.Body, calls)
			}
			want := map[string]any{"error": tc.code}
			if tc.status == http.StatusOK {
				want = map[string]any{"orderId": orderID, "storeId": tc.store, "fulfillmentMode": string(progress.Mode), "stage": string(progress.Stage), "version": float64(progress.Version)}
			}
			var got map[string]any
			if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("preparation payload %v, want %v (%v)", got, want, err)
			}
		})
	}
}

func verifyOperationsPreparationHTTP(t *testing.T, db *sql.DB, schema, orderID string, progress orders.Progress) {
	t.Helper()
	const origin = "http://localhost:13000"
	// Both transports prove the same persisted milestone and permission
	// settlement; the browser must never send a native bearer or read it.
	for _, browser := range []bool{false, true} {
		t.Run(fmt.Sprintf("operations-browser-%t", browser), func(t *testing.T) {
			for _, tc := range []struct {
				name, store            string
				status, denyAt, checks int
			}{
				{"authorized operations", "store-a", 200, 0, 2},
				{"wrong Store", "store-b", 404, 0, 2},
				{"no operations permission", "store-a", 403, 1, 1},
				{"grant revoked before response", "store-a", 403, 2, 2},
				{"revoked out of scope", "store-b", 403, 2, 2},
			} {
				t.Run(tc.name, func(t *testing.T) {
					checks := 0
					permission := func() error {
						checks++
						if checks == tc.denyAt {
							return identityaccess.ErrForbidden
						}
						return nil
					}
					actor := identityaccess.VerifiedActor{Subject: "order-proof-operator", Role: identityaccess.OperatorRole}
					var identity orderHTTPIdentity
					var token string
					if browser {
						identity, token = orderReadProof(t, func() (identityaccess.VerifiedActor, error) {
							if err := permission(); err != nil {
								return identityaccess.VerifiedActor{}, err
							}
							return actor, nil
						}, "readOrderPreparation", true)
					} else {
						identity = preparationOperationsIdentity{orderProofIdentity: func() (identityaccess.VerifiedActor, error) { return actor, nil }, permission: permission}
						token = base64.RawURLEncoding.EncodeToString(make([]byte, 32))
					}
					routes := http.NewServeMux()
					routes.Handle("GET "+orders.PreparationPath, orders.NewPreparationHandler(db, schema, identity))
					handler := browseraccess.Private(routes, map[string]bool{origin: true})
					request := httptest.NewRequest(http.MethodGet, "/v1/stores/"+tc.store+"/orders/"+orderID+"/preparation", nil)
					request.Header.Set("Authorization", "Bearer "+token)
					if browser {
						request.Header.Set("Origin", origin)
					}
					response := httptest.NewRecorder()
					handler.ServeHTTP(response, request)
					if response.Code != tc.status || checks != tc.checks || response.Header().Get("Cache-Control") != "no-store" {
						t.Fatalf("status=%d body=%s operations checks=%d", response.Code, response.Body, checks)
					}
					if browser && response.Header().Get("Access-Control-Allow-Origin") != origin {
						t.Fatal("missing admitted origin")
					}
					want := map[string]any{"error": "FORBIDDEN"}
					if tc.status == http.StatusNotFound {
						want["error"] = "NOT_FOUND"
					}
					if tc.status == http.StatusOK {
						want = map[string]any{"orderId": orderID, "storeId": tc.store, "fulfillmentMode": string(progress.Mode), "stage": string(progress.Stage), "version": float64(progress.Version)}
					}
					var got map[string]any
					if err := json.Unmarshal(response.Body.Bytes(), &got); err != nil || !reflect.DeepEqual(got, want) {
						t.Fatalf("preparation payload %v, want %v (%v)", got, want, err)
					}
				})
			}
		})
	}
}

func verifyOrderTransactionNamespace(t *testing.T, db *sql.DB, schema, orderID string, mode orders.FulfillmentMode, customer, merchant identityaccess.VerifiedActor) {
	t.Helper()
	ctx := t.Context()
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	var original string
	if err = conn.QueryRowContext(ctx, "SHOW search_path").Scan(&original); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name     string
		readOnly bool
		commit   bool
		run      func(*testing.T, *sql.Tx)
	}{
		{"preparation-read", true, true, func(t *testing.T, tx *sql.Tx) {
			got, err := orders.ReadProgress(ctx, tx, schema, orderID, "store-a", customer)
			if err != nil || got != (orders.Progress{Mode: mode, Stage: orders.Created, Version: 1}) {
				t.Fatalf("owner preparation read: %+v %v", got, err)
			}
		}},
		{"preparation-write", false, false, func(t *testing.T, tx *sql.Tx) {
			got, err := orders.RecordPreparation(ctx, tx, schema, orderID, "store-a", "namespace-proof-preparation", merchant, 1, orders.Accept, orders.AdjustmentsResolved)
			if err != nil || got != (orders.PreparationReceipt{Progress: orders.Progress{Mode: mode, Stage: orders.MerchantAccepted, Version: 2}}) {
				t.Fatalf("owner preparation write: %+v %v", got, err)
			}
		}},
		{"target-write", false, false, func(t *testing.T, tx *sql.Tx) {
			operator := identityaccess.VerifiedActor{Subject: "order-proof-operator", Role: identityaccess.OperatorRole}
			got, err := orders.RecordStageTarget(ctx, tx, schema, operator, orders.StageTargetChange{
				Mode: mode, Stage: orders.Created, OperationID: "namespace-proof-stage-target",
				TargetMinutes: 30, WarningMinutes: 10, Reason: "Synthetic transaction namespace proof",
			})
			if err != nil || got.Replay || got.Target.Version != 1 || got.Target.Mode != mode || got.Target.ApprovedBy != operator.Subject {
				t.Fatalf("owner target write: %+v %v", got, err)
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolation := sql.LevelReadCommitted
			if tc.readOnly {
				isolation = sql.LevelRepeatableRead
			}
			tx, err := conn.BeginTx(ctx, &sql.TxOptions{Isolation: isolation, ReadOnly: tc.readOnly})
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			// Starting with an unrelated transaction-local path must not affect
			// owner selection. A successful owner operation must bind that path.
			if _, err = tx.ExecContext(ctx, "SELECT pg_catalog.set_config('search_path','pg_catalog',true)"); err != nil {
				t.Fatal(err)
			}
			tc.run(t, tx)
			var path string
			if err = tx.QueryRowContext(ctx, "SHOW search_path").Scan(&path); err != nil || path != "pg_catalog,"+schema+",pg_temp" {
				t.Fatalf("canonical owner transaction namespace: %q %v", path, err)
			}
			if tc.commit {
				err = tx.Commit()
			} else {
				err = tx.Rollback()
			}
			if err != nil {
				t.Fatal(err)
			}
			if err = conn.QueryRowContext(ctx, "SHOW search_path").Scan(&path); err != nil || path != original {
				t.Fatalf("owner namespace leaked to pooled session: %q want %q: %v", path, original, err)
			}
		})
	}
	var transitions, targets int
	if err = conn.QueryRowContext(ctx, "SELECT count(*) FROM "+pq.QuoteIdentifier(schema)+".order_transitions WHERE order_id=$1", orderID).Scan(&transitions); err != nil || transitions != 0 {
		t.Fatalf("rolled-back preparation left %d transitions: %v", transitions, err)
	}
	if err = conn.QueryRowContext(ctx, "SELECT count(*) FROM "+pq.QuoteIdentifier(schema)+".order_stage_target_versions WHERE operation_id='namespace-proof-stage-target'").Scan(&targets); err != nil || targets != 0 {
		t.Fatalf("rolled-back target left %d receipts: %v", targets, err)
	}
}

// The disposable fixture supplies confirmation evidence only to exercise
// persistence. This is not a checkout, quote, WLT or customer-order proof.
// The real order projection supplies the unread event. A separate disposable
// pooled connection with a temporary namespace must not read or acknowledge
// even an existing owner relation. The healthy pool is the durable witness.
func verifyNotificationNamespace(t *testing.T, ctx context.Context, db *sql.DB, dsn, schema string, actor identityaccess.VerifiedActor, event string) {
	t.Helper()
	probe, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Close()
	probe.SetMaxOpenConns(1)
	probe.SetMaxIdleConns(1)
	testfixture.RequireRegressionPrincipal(t, ctx, probe)
	if _, err = probe.ExecContext(ctx, "CREATE TEMP TABLE notification_namespace_probe(id integer)"); err != nil {
		t.Fatal(err)
	}
	var temporary bool
	if err = probe.QueryRowContext(ctx, "SELECT pg_catalog.pg_my_temp_schema()<>0").Scan(&temporary); err != nil || !temporary {
		t.Fatalf("temporary namespace fixture: %v %v", temporary, err)
	}
	inbox, err := notifications.NewRepository(probe, schema)
	if err != nil {
		t.Fatal(err)
	}
	if page, err := inbox.List(ctx, actor, "", true); !errors.Is(err, notifications.ErrUnavailable) || !reflect.DeepEqual(page, notifications.Page{}) {
		t.Errorf("temporary namespace admitted notification read: %+v %v", page, err)
	}
	if receipt, err := inbox.MarkRead(ctx, actor, event, context.Context.Err); !errors.Is(err, notifications.ErrUnavailable) || receipt != (notifications.Receipt{}) {
		t.Errorf("temporary namespace admitted notification acknowledgement: %+v %v", receipt, err)
	}
	var unread bool
	if err = db.QueryRowContext(ctx, "SELECT read_at IS NULL FROM "+pq.QuoteIdentifier(schema)+".actor_notifications WHERE recipient_actor_id=$1 AND event_id=$2", actor.Subject, event).Scan(&unread); err != nil || !unread {
		t.Errorf("rejected acknowledgement changed owner evidence: unread=%v %v", unread, err)
	}
}

func verifyOrderPreparationPersistence(t *testing.T, ctx context.Context, db *sql.DB, dsn, schema string) {
	prefix := pq.QuoteIdentifier(schema)
	exec := func(t *testing.T, query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	denySQL := func(t *testing.T, code, query string, args ...any) {
		t.Helper()
		_, err := db.ExecContext(ctx, query, args...)
		var rejection *pq.Error
		if !errors.As(err, &rejection) || string(rejection.Code) != code {
			t.Fatalf("expected SQLSTATE %s, got %v", code, err)
		}
	}
	merchant := identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}
	outsider := identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}
	customer := identityaccess.VerifiedActor{Subject: "order-proof-customer", Role: identityaccess.CustomerRole}
	exec(t, "INSERT INTO "+prefix+".customer_carts(actor_id,store_id,version) VALUES ($1,'store-a',1)", customer.Subject)
	payload := []byte(`{"fixture":"synthetic-order-persistence-only"}`)
	digest := fmt.Sprintf("%x", sha256.Sum256(payload))
	for i, tc := range []struct {
		mode  orders.FulfillmentMode
		ready orders.Stage
	}{
		{orders.BthwaniCaptain, orders.ReadyForDispatch},
		{orders.PartnerCaptain, orders.ReadyForStoreCaptain},
		{orders.CustomerPickup, orders.ReadyForCustomerPickup},
	} {
		t.Run(string(tc.mode), func(t *testing.T) {
			suffix := fmt.Sprintf("%032x", i+1)
			checkout, orderID := "checkout-"+suffix, "order-"+suffix
			exec(t, "INSERT INTO "+prefix+".checkout_intents(checkout_id,operation_id,actor_id,store_id,cart_version,sales_channel,recipient_purpose,fulfillment_mode,request_hash) VALUES ($1,$2,$3,'store-a',1,'MARKETPLACE','SELF',$4,$5)", checkout, "order-proof-"+suffix, customer.Subject, tc.mode, make([]byte, 32))
			insert := "INSERT INTO " + prefix + ".orders(checkout_id,quote_version,quote_expires_at,agreement_version,cancellation_policy,quote_payload,quote_digest) VALUES ($1,1,statement_timestamp()+$2::interval,1,'OPERATIONS_ONLY',$3,$4)"
			denySQL(t, "23514", insert, checkout, "-1 minute", payload, digest)
			denySQL(t, "23514", "INSERT INTO "+prefix+".orders(checkout_id,quote_version,quote_expires_at,agreement_version,cancellation_policy,quote_payload,quote_digest) VALUES ($1,1,'infinity',1,'OPERATIONS_ONLY',$2,$3)", checkout, payload, digest)
			denySQL(t, "23514", insert, checkout, "1 minute", payload, "wrong-digest")
			exec(t, insert, checkout, "1 minute", payload, digest)
			denySQL(t, "23505", insert, checkout, "1 minute", payload, digest)
			denySQL(t, "P0001", "UPDATE "+prefix+".orders SET agreement_version=2 WHERE order_id=$1", orderID)
			denySQL(t, "P0001", "DELETE FROM "+prefix+".orders WHERE order_id=$1", orderID)
			transitionInsert := "INSERT INTO " + prefix + ".order_transitions(order_id,version,acting_actor_id,operation_id,action,stage) VALUES ($1,$2,'merchant-a',$3,$4,$5)"
			for _, invalid := range []struct {
				version       int
				action, stage string
			}{
				{1, "ACCEPT", "MERCHANT_ACCEPTED"},
				{2, "ACCEPT", "PREPARING"},
				{2, "START_PREPARATION", "MERCHANT_ACCEPTED"},
				{2, "MARK_READY", string(tc.ready)},
				{3, "ACCEPT", "MERCHANT_ACCEPTED"},
				{3, "START_PREPARATION", string(tc.ready)},
				{4, "MARK_READY", "PREPARING"},
				{5, "MARK_READY", string(tc.ready)},
			} {
				denySQL(t, "23514", transitionInsert, orderID, invalid.version, "invalid-milestone", invalid.action, invalid.stage)
			}
			denySQL(t, "23514", "INSERT INTO "+prefix+".order_transitions(order_id,version,acting_actor_id,operation_id,action,stage,occurred_at) VALUES ($1,2,'merchant-a','invalid-time','ACCEPT','MERCHANT_ACCEPTED','infinity')", orderID)
			denySQL(t, "23503", transitionInsert, orderID, 4, "gap-proof", "MARK_READY", tc.ready)
			read := func(actor identityaccess.VerifiedActor, store, id string, isolation sql.IsolationLevel) (orders.Progress, error) {
				tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true, Isolation: isolation})
				if err != nil {
					return orders.Progress{}, err
				}
				defer tx.Rollback()
				progress, err := orders.ReadProgress(ctx, tx, schema, id, store, actor)
				if err != nil {
					return orders.Progress{}, err
				}
				if err = tx.Commit(); err != nil {
					return orders.Progress{}, err
				}
				return progress, nil
			}
			checkRead := func(actor identityaccess.VerifiedActor, want orders.Progress) {
				t.Helper()
				got, err := read(actor, "store-a", orderID, sql.LevelRepeatableRead)
				if err != nil || got != want {
					t.Fatalf("scope read: got %+v %v; want %+v", got, err, want)
				}
			}
			for _, actor := range []identityaccess.VerifiedActor{customer, merchant} {
				checkRead(actor, orders.Progress{Mode: tc.mode, Stage: orders.Created, Version: 1})
			}
			if i == 0 {
				t.Run("CanonicalTransactionNamespace", func(t *testing.T) {
					verifyOrderTransactionNamespace(t, db, schema, orderID, tc.mode, customer, merchant)
				})
				t.Run("writable snapshot denied for an Order read", func(t *testing.T) {
					tx, err := db.BeginTx(t.Context(), &sql.TxOptions{Isolation: sql.LevelRepeatableRead})
					if err != nil {
						t.Fatal(err)
					}
					defer tx.Rollback()
					got, err := orders.ReadProgress(t.Context(), tx, schema, orderID, "store-a", customer)
					if !errors.Is(err, orders.ErrInvalidCommand) || got != (orders.Progress{}) {
						t.Fatalf("writable Order read: got %+v %v, want no progress and ErrInvalidCommand", got, err)
					}
					t.Log("ORDER_READ_WRITABLE_SNAPSHOT_DENIED")
				})
			}
			foreignCustomer := identityaccess.VerifiedActor{Subject: "foreign-order-customer", Role: identityaccess.CustomerRole}
			operator := identityaccess.VerifiedActor{Subject: "operator-proof", Role: identityaccess.OperatorRole}
			for _, c := range []struct {
				actor     identityaccess.VerifiedActor
				store, id string
				isolation sql.IsolationLevel
				want      error
			}{
				{foreignCustomer, "store-a", orderID, sql.LevelRepeatableRead, orders.ErrOrderScope},
				{outsider, "store-a", orderID, sql.LevelRepeatableRead, orders.ErrOrderScope},
				{merchant, "store-b", orderID, sql.LevelRepeatableRead, orders.ErrOrderScope},
				{customer, "store-a", "order-ffffffffffffffffffffffffffffffff", sql.LevelRepeatableRead, orders.ErrOrderScope},
				{operator, "store-a", orderID, sql.LevelRepeatableRead, orders.ErrInvalidCommand},
				{customer, "store-a", orderID, sql.LevelReadCommitted, orders.ErrInvalidCommand},
				{customer, "store-a", "invalid", sql.LevelRepeatableRead, orders.ErrInvalidCommand},
			} {
				got, err := read(c.actor, c.store, c.id, c.isolation)
				if !errors.Is(err, c.want) || got != (orders.Progress{}) {
					t.Fatalf("read scope refusal: %+v %v want %v", got, err, c.want)
				}
			}
			// An identical schema in a different database confers no authority.
			other, err := sql.Open("postgres", "postgres://bthwani_dsh_regression_owner:"+os.Getenv("BTHWANI_CI_DISPOSABLE_PASSWORD")+"@127.0.0.1:5432/bthwani_dsh_boundary_fixture?sslmode=disable")
			if err != nil {
				t.Fatal(err)
			}
			defer other.Close()
			tx, err := other.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
			if err != nil {
				t.Fatal(err)
			}
			_, err = orders.RecordPreparation(ctx, tx, "dsh_test_seed_boundary", orderID, "store-a", "foreign-db-proof", merchant, 1, orders.Accept, orders.AdjustmentsResolved)
			tx.Rollback()
			if !errors.Is(err, orders.ErrInvalidCommand) {
				t.Fatalf("unadmitted database write: %v", err)
			}
			tx, err = other.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
			if err != nil {
				t.Fatal(err)
			}
			got, err := orders.ReadProgress(ctx, tx, "dsh_test_seed_boundary", orderID, "store-a", customer)
			tx.Rollback()
			if !errors.Is(err, orders.ErrInvalidCommand) || got != (orders.Progress{}) {
				t.Fatalf("unadmitted database read: %+v %v", got, err)
			}

			type result struct {
				receipt orders.PreparationReceipt
				err     error
			}
			command := func(actor identityaccess.VerifiedActor, store, op string, expected int64, action orders.PreparationAction, readiness orders.AdjustmentReadiness, commit bool, isolation sql.IsolationLevel) result {
				tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: isolation})
				if err != nil {
					return result{err: err}
				}
				defer tx.Rollback()
				receipt, err := orders.RecordPreparation(ctx, tx, schema, orderID, store, op, actor, expected, action, readiness)
				if err == nil && commit {
					err = tx.Commit()
				}
				return result{receipt, err}
			}
			run := func(op string, version int64, action orders.PreparationAction, readiness orders.AdjustmentReadiness) result {
				return command(merchant, "store-a", op, version, action, readiness, true, sql.LevelReadCommitted)
			}
			checkError := func(r result, want error) {
				t.Helper()
				if !errors.Is(r.err, want) || r.receipt != (orders.PreparationReceipt{}) {
					t.Fatalf("unexpected refusal %+v want %v", r, want)
				}
			}
			check := func(r result, version int64, stage orders.Stage, replay bool) {
				t.Helper()
				if r.err != nil || r.receipt != (orders.PreparationReceipt{Progress: orders.Progress{Mode: tc.mode, Stage: stage, Version: version}, Replay: replay}) {
					t.Fatalf("unexpected result %+v", r)
				}
			}
			// Actual transaction failures must never return a successful receipt.
			if i == 0 {
				withTx := func(fn func(*sql.Tx)) {
					t.Helper()
					tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
					if err != nil {
						t.Fatal(err)
					}
					defer tx.Rollback()
					fn(tx)
				}
				withTx(func(tx *sql.Tx) {
					if err := tx.Rollback(); err != nil {
						t.Fatal(err)
					}
					receipt, err := orders.RecordPreparation(ctx, tx, schema, orderID, "store-a", "closed-tx", merchant, 1, orders.Accept, orders.AdjustmentsResolved)
					checkError(result{receipt, err}, sql.ErrTxDone)
				})
				withTx(func(tx *sql.Tx) {
					receipt, err := orders.RecordPreparation(ctx, tx, "dsh_test_absent_order_schema", orderID, "store-a", "absent-schema", merchant, 1, orders.Accept, orders.AdjustmentsResolved)
					if !errors.Is(err, sql.ErrNoRows) || receipt != (orders.PreparationReceipt{}) {
						t.Fatalf("missing owner schema: %+v %v", receipt, err)
					}
				})
				withTx(func(tx *sql.Tx) {
					// DDL is confined to this disposable transaction and rolled back.
					if _, err := tx.ExecContext(ctx, "ALTER TABLE "+prefix+".order_transitions RENAME TO unavailable_order_transitions"); err != nil {
						t.Fatal(err)
					}
					receipt, err := orders.RecordPreparation(ctx, tx, schema, orderID, "store-a", "missing-history", merchant, 1, orders.Accept, orders.AdjustmentsResolved)
					var rejection *pq.Error
					if !errors.As(err, &rejection) || rejection.Code != "42P01" || receipt != (orders.PreparationReceipt{}) {
						t.Fatalf("missing history: %+v %v", receipt, err)
					}
				})
				withTx(func(tx *sql.Tx) {
					// A database-side refusal after the domain decision exercises
					// actual failure propagation and rollback, not a fake SQL client.
					if _, err := tx.ExecContext(ctx, "ALTER TABLE "+prefix+".order_transitions ADD CONSTRAINT fixture_reject_write CHECK (false) NOT VALID"); err != nil {
						t.Fatal(err)
					}
					receipt, err := orders.RecordPreparation(ctx, tx, schema, orderID, "store-a", "reject-write", merchant, 1, orders.Accept, orders.AdjustmentsResolved)
					var rejection *pq.Error
					if !errors.As(err, &rejection) || rejection.Code != "23514" || receipt != (orders.PreparationReceipt{}) {
						t.Fatalf("database refusal: %+v %v", receipt, err)
					}
				})
				withTx(func(tx *sql.Tx) {
					// Reproduce a corrupt retained history from the former baseline
					// inside a disposable rollback-only transaction. Fresh storage
					// rejects this tuple; owner replay must also fail closed on it.
					if _, err := tx.ExecContext(ctx, "ALTER TABLE "+prefix+".order_transitions DROP CONSTRAINT order_transition_milestone"); err != nil {
						t.Fatal(err)
					}
					if _, err := tx.ExecContext(ctx, "INSERT INTO "+prefix+".order_transitions(order_id,version,acting_actor_id,operation_id,action,stage) VALUES ($1,2,'merchant-a','corrupt-stage','ACCEPT','READY_FOR_DISPATCH')", orderID); err != nil {
						t.Fatal(err)
					}
					receipt, err := orders.RecordPreparation(ctx, tx, schema, orderID, "store-a", "corrupt-stage", merchant, 1, orders.Accept, orders.AdjustmentsResolved)
					checkError(result{receipt, err}, orders.ErrInvalidProgress)
					// Reject every mutation and replay when the predecessor history
					// is illegal, even if the requested operation has not occurred.
					receipt, err = orders.RecordPreparation(ctx, tx, schema, orderID, "store-a", "different-operation", merchant, 2, orders.MarkReady, orders.AdjustmentsResolved)
					checkError(result{receipt, err}, orders.ErrInvalidProgress)

				})
			}
			checkError(command(outsider, "store-a", "scope-proof", 1, orders.Accept, orders.AdjustmentsResolved, true, sql.LevelReadCommitted), orders.ErrOrderScope)
			checkError(command(merchant, "store-b", "scope-proof", 1, orders.Accept, orders.AdjustmentsResolved, true, sql.LevelReadCommitted), orders.ErrOrderScope)
			checkError(command(customer, "store-a", "scope-proof", 1, orders.Accept, orders.AdjustmentsResolved, true, sql.LevelReadCommitted), orders.ErrInvalidCommand)
			checkError(command(merchant, "store-a", "invalid-iso", 1, orders.Accept, orders.AdjustmentsResolved, true, sql.LevelRepeatableRead), orders.ErrInvalidCommand)
			checkError(run("skip-proof", 1, orders.StartPreparation, orders.AdjustmentsResolved), orders.ErrTransition)
			// A rollback must not leave an event or block the original operation.
			check(command(merchant, "store-a", "accept-proof", 1, orders.Accept, orders.AdjustmentsResolved, false, sql.LevelReadCommitted), 2, orders.MerchantAccepted, false)
			results := make(chan result, 2)
			for range 2 {
				go func() { results <- run("accept-proof", 1, orders.Accept, orders.AdjustmentsResolved) }()
			}
			a, b := <-results, <-results
			check(a, 2, orders.MerchantAccepted, a.receipt.Replay)
			check(b, 2, orders.MerchantAccepted, b.receipt.Replay)
			if a.receipt.Replay == b.receipt.Replay {
				t.Fatal("identical concurrent retries did not converge")
			}
			checkError(run("accept-proof", 2, orders.StartPreparation, orders.AdjustmentsResolved), orders.ErrOperationConflict)
			// Different operations at the same version must have exactly one winner.
			go func() { results <- run("prepare-one", 2, orders.StartPreparation, orders.AdjustmentsResolved) }()
			go func() { results <- run("prepare-two", 2, orders.StartPreparation, orders.AdjustmentsResolved) }()
			a, b = <-results, <-results
			if a.err != nil {
				a, b = b, a
			}
			check(a, 3, orders.Preparing, false)
			checkError(b, orders.ErrVersion)
			checkError(run("ready-proof", 3, orders.MarkReady, orders.AdjustmentsPending), orders.ErrReadiness)
			inbox, err := notifications.NewRepository(db, schema)
			if err != nil {
				t.Fatal(err)
			}
			event := "order-ready-" + orderID[len("order-"):]
			for _, wrongStage := range []orders.Stage{orders.ReadyForDispatch, orders.ReadyForStoreCaptain, orders.ReadyForCustomerPickup} {
				if wrongStage == tc.ready {
					continue
				}
				denySQL(t, "23514", transitionInsert, orderID, 4, "wrong-ready-mode", "MARK_READY", wrongStage)
				checkRead(customer, orders.Progress{Mode: tc.mode, Stage: orders.Preparing, Version: 3})
				if _, err := inbox.MarkRead(ctx, customer, event, context.Context.Err); !errors.Is(err, notifications.ErrNotFound) {
					t.Fatalf("wrong-mode readiness leaked into inbox: %v", err)
				}
			}
			check(command(merchant, "store-a", "ready-proof", 3, orders.MarkReady, orders.AdjustmentsResolved, false, sql.LevelReadCommitted), 4, tc.ready, false)
			if _, err := inbox.MarkRead(ctx, customer, event, context.Context.Err); !errors.Is(err, notifications.ErrNotFound) {
				t.Fatalf("rolled back readiness leaked into inbox: %v", err)
			}
			check(run("ready-proof", 3, orders.MarkReady, orders.AdjustmentsResolved), 4, tc.ready, false)
			check(run("ready-proof", 3, orders.MarkReady, orders.AdjustmentsResolved), 4, tc.ready, true)
			if i == 0 {
				if !t.Run("NotificationNamespaceAdmission", func(t *testing.T) {
					verifyNotificationNamespace(t, ctx, db, dsn, schema, customer, event)
				}) {
					t.FailNow()
				}
			}
			legacy, err := inbox.List(ctx, customer, "", false)
			if err != nil || legacy.UnreadCount != 0 || len(legacy.Items) != 0 {
				t.Fatalf("legacy inbox returned readiness: %+v %v", legacy, err)
			}
			page, err := inbox.List(ctx, customer, "", true)
			if err != nil || page.UnreadCount != 1 || len(page.Items) != i+1 || page.Items[0].ID != event || page.Items[0].Kind != "ORDER_READY" {
				t.Fatalf("committed readiness inbox: %+v %v", page, err)
			}
			handler := notifications.NewHandler(orderProofIdentity(func() (identityaccess.VerifiedActor, error) {
				return customer, nil
			}), inbox)
			request := httptest.NewRequest(http.MethodGet, notifications.InboxPath+"?includeOrderReadiness=1", nil)
			request.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(make([]byte, 32)))
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			var httpPage notifications.Page
			if err := json.Unmarshal(response.Body.Bytes(), &httpPage); err != nil || response.Code != http.StatusOK || !reflect.DeepEqual(httpPage, page) {
				t.Fatalf("readiness HTTP readback: %d %s (%v)", response.Code, response.Body, err)
			}
			for _, denied := range []identityaccess.VerifiedActor{
				{Subject: customer.Subject, Role: identityaccess.CaptainRole},
				{Subject: "unrelated-recipient", Role: identityaccess.CustomerRole},
			} {
				page, err = inbox.List(ctx, denied, "", true)
				if err != nil || page.UnreadCount != 0 || len(page.Items) != 0 {
					t.Fatalf("foreign inbox exposed readiness: %+v %v", page, err)
				}
				if _, err = inbox.List(ctx, denied, event, true); !errors.Is(err, notifications.ErrInvalid) {
					t.Fatalf("foreign inbox admitted readiness cursor: %v", err)
				}
				if _, err = inbox.MarkRead(ctx, denied, event, context.Context.Err); !errors.Is(err, notifications.ErrNotFound) {
					t.Fatalf("foreign inbox admitted readiness acknowledgement: %v", err)
				}
			}
			// Two concurrent acknowledgements must converge to the same owner
			// receipt. A later retry cannot advance its immutable first timestamp.
			type acknowledgement struct {
				receipt notifications.Receipt
				err     error
			}
			acks := make(chan acknowledgement, 2)
			start := make(chan struct{})
			for range 2 {
				go func() {
					<-start
					receipt, err := inbox.MarkRead(ctx, customer, event, context.Context.Err)
					acks <- acknowledgement{receipt, err}
				}()
			}
			close(start)
			wantAck := notifications.Receipt{ActorID: customer.Subject, ID: event, Read: true}
			for range 2 {
				got := <-acks
				if got.err != nil || got.receipt != wantAck {
					t.Fatalf("readiness acknowledgement: %+v %v", got.receipt, got.err)
				}
			}
			var first, repeated sql.NullTime
			const readAt = "SELECT read_at FROM "
			query := readAt + prefix + ".actor_notifications WHERE recipient_actor_id=$1 AND event_id=$2"
			if err = db.QueryRowContext(ctx, query, customer.Subject, event).Scan(&first); err != nil || !first.Valid {
				t.Fatalf("missing durable acknowledgement: %v", err)
			}
			if got, err := inbox.MarkRead(ctx, customer, event, context.Context.Err); err != nil || got != wantAck {
				t.Fatalf("readiness acknowledgement replay: %+v %v", got, err)
			}
			if err = db.QueryRowContext(ctx, query, customer.Subject, event).Scan(&repeated); err != nil || !repeated.Valid || !first.Time.Equal(repeated.Time) {
				t.Fatalf("acknowledgement replay changed first timestamp: %v", err)
			}
			page, err = inbox.List(ctx, customer, "", true)
			if err != nil || page.UnreadCount != 0 || len(page.Items) != i+1 || !page.Items[0].Read {
				t.Fatalf("readiness acknowledgement readback: %+v %v", page, err)
			}
			for _, actor := range []identityaccess.VerifiedActor{customer, merchant} {
				checkRead(actor, orders.Progress{Mode: tc.mode, Stage: tc.ready, Version: 4})
			}
			verifyPreparationHTTP(t, db, schema, orderID, orders.Progress{Mode: tc.mode, Stage: tc.ready, Version: 4})
			verifyOperationsPreparationHTTP(t, db, schema, orderID, orders.Progress{Mode: tc.mode, Stage: tc.ready, Version: 4})

			check(run("accept-proof", 1, orders.Accept, orders.AdjustmentsPending), 2, orders.MerchantAccepted, true)
			checkError(run("repeat-ready", 4, orders.MarkReady, orders.AdjustmentsResolved), orders.ErrTransition)
			denySQL(t, "P0001", "UPDATE "+prefix+".order_transitions SET stage='PREPARING' WHERE order_id=$1", orderID)
			denySQL(t, "P0001", "DELETE FROM "+prefix+".order_transitions WHERE order_id=$1", orderID)
			// Durable readback through a different transaction, exact versions and actor.
			rows, err := db.QueryContext(ctx, "SELECT version,stage,acting_actor_id FROM "+prefix+".order_transitions WHERE order_id=$1 ORDER BY version", orderID)
			if err != nil {
				t.Fatal(err)
			}
			defer rows.Close()
			for index, want := range []orders.Stage{orders.MerchantAccepted, orders.Preparing, tc.ready} {
				var version int64
				var stage orders.Stage
				var actor string
				if !rows.Next() {
					t.Fatal("missing durable event")
				}
				if err = rows.Scan(&version, &stage, &actor); err != nil || version != int64(index+2) || stage != want || actor != merchant.Subject {
					t.Fatalf("durable event %d %s %s %v", version, stage, actor, err)
				}
			}
			if rows.Next() || rows.Err() != nil {
				t.Fatal("unexpected durable events")
			}
		})
	}
	// One statement supplies the same confirmation time to 21 Orders.
	// Following a cursor through them must use the Order ID tie breaker.
	exec(t, "INSERT INTO "+prefix+".checkout_intents(checkout_id,operation_id,actor_id,store_id,cart_version,sales_channel,recipient_purpose,fulfillment_mode,request_hash) "+
		"SELECT 'checkout-'||lpad(to_hex(n),32,'0'),'directory-proof-'||n,$1,'store-a',1,'MARKETPLACE','SELF','CUSTOMER_PICKUP',$2 FROM generate_series(4,24) n",
		customer.Subject, make([]byte, 32))
	exec(t, "INSERT INTO "+prefix+".orders(checkout_id,quote_version,quote_expires_at,agreement_version,cancellation_policy,quote_payload,quote_digest) "+
		"SELECT checkout_id,1,statement_timestamp()+interval '1 minute',1,'OPERATIONS_ONLY',$1,$2 FROM "+prefix+".checkout_intents WHERE actor_id=$3 AND operation_id LIKE 'directory-proof-%'",
		payload, digest, customer.Subject)
	verifyOrderDirectoryHTTP(t, db, schema, customer)
	t.Run("MerchantDirectory", func(t *testing.T) { verifyMerchantOrderDirectoryHTTP(t, db, schema) })
	t.Run("StageTargets", func(t *testing.T) { verifyStageTargetPersistence(t, ctx, db, schema) })
}

func verifyMerchantOrderDirectoryHTTP(t *testing.T, db *sql.DB, schema string) {
	t.Helper()
	merchant := identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}
	foreign := identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}
	customer := identityaccess.VerifiedActor{Subject: "order-proof-customer", Role: identityaccess.CustomerRole}
	id := func(i int) string { return fmt.Sprintf("order-%032x", i) }
	type entry struct{ OrderID, StoreID, ConfirmedAt string }
	type page struct {
		ActorID, StoreID, NextCursor string
		Orders                       []entry
	}
	read := func(actor identityaccess.VerifiedActor, store, query string, revoke, transfer bool, want int) (result page) {
		t.Helper()
		calls := 0
		identity := orderProofIdentity(func() (identityaccess.VerifiedActor, error) {
			calls++
			if calls == 2 && revoke {
				return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
			}
			if calls == 2 && transfer {
				stmt := "UPDATE " + pq.QuoteIdentifier(schema) + ".stores SET owner_actor_id=$1 WHERE id='store-a'"
				if _, err := db.ExecContext(t.Context(), stmt, "merchant-new"); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					if _, err := db.ExecContext(context.Background(), stmt, merchant.Subject); err != nil {
						t.Error(err)
					}
				})
			}
			return actor, nil
		})
		mux := http.NewServeMux()
		mux.Handle(orders.MerchantDirectoryPath, orders.NewMerchantDirectoryHandler(db, schema, identity))
		req := httptest.NewRequest(http.MethodGet, "/v1/stores/"+store+"/orders"+query, nil)
		req.Header.Set("Authorization", "Bearer "+base64.RawURLEncoding.EncodeToString(make([]byte, 32)))
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		if res.Code != want || res.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("merchant directory %d %s; want %d", res.Code, res.Body, want)
		}
		if want == 200 {
			decoder := json.NewDecoder(res.Body)
			decoder.DisallowUnknownFields()
			if err := decoder.Decode(&result); err != nil || result.ActorID != actor.Subject || result.StoreID != store || result.Orders == nil || calls != 2 {
				t.Fatalf("merchant projection %+v calls=%d err=%v", result, calls, err)
			}
		} else {
			var body map[string]string
			codes := map[int]string{400: "INVALID_REQUEST", 401: "UNAUTHORIZED", 403: "FORBIDDEN", 404: "NOT_FOUND"}
			if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil || len(body) != 1 || body["error"] != codes[want] {
				t.Fatalf("merchant refusal %s", res.Body)
			}
		}
		return result
	}
	first := read(merchant, "store-a", "", false, false, 200)
	if len(first.Orders) != 20 || first.NextCursor != id(5) {
		t.Fatalf("merchant first page %+v", first)
	}
	for i, row := range first.Orders {
		if row.OrderID != id(24-i) || row.StoreID != "store-a" || row.ConfirmedAt == "" {
			t.Fatalf("merchant row %+v", row)
		}
	}
	last := read(merchant, "store-a", "?after="+first.NextCursor, false, false, 200)
	if len(last.Orders) != 4 || last.Orders[0].OrderID != id(4) || last.Orders[3].OrderID != id(1) || last.NextCursor != "" {
		t.Fatalf("merchant last page %+v", last)
	}
	if empty := read(merchant, "store-b", "", false, false, 200); len(empty.Orders) != 0 {
		t.Fatalf("unexpected empty store page %+v", empty)
	}
	read(merchant, "store-b", "?after="+id(21), false, false, 404)
	read(foreign, "store-a", "", false, false, 404)
	read(merchant, "store-unknown", "", false, false, 404)
	read(customer, "store-a", "", false, false, 403)
	read(merchant, "store-a", "?after="+id(21)+"&after="+id(20), false, false, 400)
	read(merchant, "store-a", "", true, false, 401)
	read(merchant, "store-a", "", false, true, 404)
}
