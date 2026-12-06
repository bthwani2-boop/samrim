package stores

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestMerchantStoreProfileHTTPBoundary(t *testing.T) {
	service := &Lifecycle{identity: fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}}
	handler := NewMerchantStoreProfileHandler(service)
	const path = "/v1/stores/store-a/profile"
	const valid = "{\"operationId\":\"profile-operation-001\",\"expectedVersion\":1,\"name\":\"Store\",\"description\":\"\"}"
	for _, tc := range []struct {
		name, method, path, body, token, origin string
		status                                  int
	}{
		{"head without body", "HEAD", path, "", "token", "", 405},
		{"head with command", "HEAD", path, valid, "token", "", 405},
		{"read with command", "GET", path, valid, "token", "", 400},
		{"post with command", "POST", path, valid, "token", "", 405},
		{"put with command", "PUT", path, valid, "token", "", 405},
		{"delete with command", "DELETE", path, valid, "token", "", 405},
		{"options", "OPTIONS", path, "", "", "", 405},
		{"anonymous read", "GET", path, "", "", "", 401},
		{"anonymous write", "PATCH", path, valid, "", "", 401},
		{"forged actor", "PATCH", path + "?actorId=merchant-b", valid, "token", "", 400},
		{"cross origin", "PATCH", path, valid, "token", "https://foreign.example", 400},
		{"missing description", "PATCH", path, "{\"operationId\":\"profile-operation-001\",\"expectedVersion\":1,\"name\":\"Store\"}", "token", "", 400},
		{"null description", "PATCH", path, strings.Replace(valid, "\"description\":\"\"", "\"description\":null", 1), "token", "", 400},
		{"case variant", "PATCH", path, strings.Replace(valid, "\"name\":\"Store\"", "\"name\":\"Store\",\"Name\":\"other\"", 1), "token", "", 400},
		{"duplicate field", "PATCH", path, strings.Replace(valid, "\"name\":\"Store\"", "\"name\":\"Store\",\"name\":\"other\"", 1), "token", "", 400},
		{"publication injection", "PATCH", path, strings.TrimSuffix(valid, "}") + ",\"published\":true}", "token", "", 400},
		{"invalid version", "PATCH", path, strings.Replace(valid, "\"expectedVersion\":1", "\"expectedVersion\":9007199254740991", 1), "token", "", 400},
		{"oversized", "PATCH", path, strings.Repeat("x", 17000), "token", "", 400},
		{"owner unavailable", "PATCH", path, valid, "token", "", 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			if tc.token != "" {
				req.Header.Set("Authorization", "Bearer "+testfixture.Bearer(tc.token))
			}
			if tc.method != "GET" {
				req.Header.Set("Content-Type", "application/json")
			}
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
			}
			if tc.status == 405 && (w.Header().Get("Allow") != "GET, PATCH" || w.Body.String() != "{\"code\":\"METHOD_NOT_ALLOWED\"}\n") {
				t.Fatalf("method rejection did not identify admitted operations: %v %s", w.Header(), w.Body.String())
			}
		})
	}
}

func TestMerchantStoreProfileRealPostgres(t *testing.T) {
	db, ctx, schema, _ := testfixture.MerchantFixture(t, "profile", 45*time.Second)
	for _, q := range []string{
		"INSERT INTO " + schema + ".service_cities(id,active) VALUES('sanaa',true)",
		"INSERT INTO " + schema + ".verticals(id,active) VALUES('grocery',true)",
		"INSERT INTO " + schema + ".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES ('store-a','merchant-a','sanaa','grocery','DIRECT','Original',false),('store-b','merchant-a','sanaa','grocery','MARKETPLACE','Published',true),('store-c','merchant-b','sanaa','grocery','DIRECT','Other',false)",
	} {
		if _, err := db.ExecContext(ctx, q); err != nil {
			t.Fatal(err)
		}
	}
	grants, err := NewPostgresRepository(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	service, err := NewLifecycle(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, grants)
	if err != nil {
		t.Fatal(err)
	}
	handler := NewMerchantStoreProfileHandler(service)
	send := func(method, store, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/v1/stores/"+store+"/profile", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("token"))
		if method != "GET" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	call := func(method, store, body string, status int) []byte {
		t.Helper()
		w := send(method, store, body)
		if w.Code != status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s %s: %d %s", method, store, w.Code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	const name = "\u0645\u062a\u062c\u0631 \u062c\u062f\u064a\u062f"
	const description = "\u0648\u0635\u0641"
	command := MerchantStoreProfileChange{OperationID: "profile-operation-001", ExpectedVersion: 1, Name: name, Description: description}
	body, err := json.Marshal(command)
	if err != nil {
		t.Fatal(err)
	}
	change := string(body)
	// A safe or unsupported HTTP method cannot create or replay a command.
	call("HEAD", "store-a", change, 405)
	call("HEAD", "store-a", "", 405)
	call("GET", "store-a", change, 400)
	call("POST", "store-a", change, 405)
	var initial MerchantStoreProfile
	if err := json.Unmarshal(call("GET", "store-a", "", 200), &initial); err != nil || initial.Version != 1 || initial.Name != "Original" || initial.Published {
		t.Fatalf("rejected method changed current profile: %+v %v", initial, err)
	}
	var before int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_profile_commands").Scan(&before); err != nil || before != 0 {
		t.Fatalf("rejected method created a command: count=%d %v", before, err)
	}
	call("GET", "store-c", "", 403)
	call("PATCH", "store-c", change, 403)
	call("PATCH", "store-b", change, 403)
	// Simultaneous identical requests may replay but may not create another
	// durable version or command. The final response must bind to one result.
	const workers = 8
	var wg sync.WaitGroup
	start := make(chan struct{})
	results := make(chan *httptest.ResponseRecorder, workers)
	for range workers {
		wg.Go(func() { <-start; results <- send("PATCH", "store-a", change) })
	}
	close(start)
	wg.Wait()
	close(results)
	var first MerchantStoreProfileResult
	fresh := 0
	for w := range results {
		var receipt MerchantStoreProfileResult
		if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &receipt) != nil {
			t.Fatalf("concurrent command: %d %s", w.Code, w.Body.String())
		}
		if receipt.Profile != (MerchantStoreProfile{StoreID: "store-a", ActorID: "merchant-a", Name: name, Description: description, Version: 2}) {
			t.Fatalf("incorrect receipt %+v", receipt)
		}
		if !receipt.Replay {
			fresh++
			first = receipt
		}
	}
	if fresh != 1 {
		t.Fatalf("fresh results=%d want 1", fresh)
	}
	var replay MerchantStoreProfileResult
	if err = json.Unmarshal(call("PATCH", "store-a", change, 200), &replay); err != nil || !replay.Replay || replay.Profile != first.Profile {
		t.Fatalf("replay %+v %v", replay, err)
	}
	call("PATCH", "store-a", strings.Replace(change, description, "different", 1), 409)
	call("PATCH", "store-a", strings.Replace(change, "operation-001", "operation-002", 1), 409)
	var read MerchantStoreProfile
	if err = json.Unmarshal(call("GET", "store-a", "", 200), &read); err != nil || read != first.Profile {
		t.Fatalf("readback %+v %v", read, err)
	}
	var actualName, actualDescription, owner, relation, city, vertical string
	var published bool
	var version, count int
	err = db.QueryRowContext(ctx, "SELECT name,description,owner_actor_id,relation,city_id,vertical_id,published,profile_version,(SELECT count(*) FROM "+schema+".store_profile_commands) FROM "+schema+".stores WHERE id='store-a'").Scan(&actualName, &actualDescription, &owner, &relation, &city, &vertical, &published, &version, &count)
	if err != nil || actualName != name || actualDescription != description || owner != "merchant-a" || relation != "DIRECT" || city != "sanaa" || vertical != "grocery" || published || version != 2 || count != 1 {
		t.Fatalf("durable state mismatch: %v version=%d count=%d", err, version, count)
	}
	// Establish a synthetic publication transition; this tests recovery after
	// publication, not the independent publication authority.
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".stores SET published=true WHERE id='store-a'"); err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(call("PATCH", "store-a", change, 200), &replay); err != nil || !replay.Replay || replay.Profile != first.Profile {
		t.Fatalf("published replay lost immutable receipt: %+v %v", replay, err)
	}
	if err = json.Unmarshal(call("GET", "store-a", "", 200), &read); err != nil || !read.Published || read.Version != first.Profile.Version {
		t.Fatalf("current published profile not preserved: %+v %v", read, err)
	}
	call("PATCH", "store-a", strings.Replace(change, description, "different", 1), 409)
	nextCommand := MerchantStoreProfileChange{OperationID: "profile-operation-003", ExpectedVersion: 2, Name: "Next draft", Description: description}
	nextBody, err := json.Marshal(nextCommand)
	if err != nil {
		t.Fatal(err)
	}
	rejected := call("PATCH", "store-a", string(nextBody), 403)
	var failure map[string]string
	if err = json.Unmarshal(rejected, &failure); err != nil || failure["code"] != "STORE_PROFILE_PUBLISHED" {
		t.Fatalf("published fresh rejection not explicit: %s %v", rejected, err)
	}
	call("PATCH", "store-c", change, 403)
	err = db.QueryRowContext(ctx, "SELECT published,profile_version,(SELECT count(*) FROM "+schema+".store_profile_commands) FROM "+schema+".stores WHERE id='store-a'").Scan(&published, &version, &count)
	if err != nil || !published || version != 2 || count != 1 {
		t.Fatalf("recovery changed published Store: %v version=%d count=%d", err, version, count)
	}
	// Publication denial is not a terminal receipt. On lawful withdrawal
	// the same command/version can be admitted without creating a new key.
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".stores SET published=false WHERE id='store-a'"); err != nil {
		t.Fatal(err)
	}
	var next MerchantStoreProfileResult
	if err = json.Unmarshal(call("PATCH", "store-a", string(nextBody), 200), &next); err != nil || next.Replay || next.Profile.Version != 3 || next.Profile.Name != nextCommand.Name {
		t.Fatalf("withdrawn publication did not admit original pending command: %+v %v", next, err)
	}
	if err = json.Unmarshal(call("PATCH", "store-a", change, 200), &replay); err != nil || !replay.Replay || replay.Profile != first.Profile {
		t.Fatalf("old receipt changed after subsequent mutation: %+v %v", replay, err)
	}
	err = db.QueryRowContext(ctx, "SELECT profile_version,(SELECT count(*) FROM "+schema+".store_profile_commands) FROM "+schema+".stores WHERE id='store-a'").Scan(&version, &count)
	if err != nil || version != 3 || count != 2 {
		t.Fatalf("second command mismatch: %v version=%d count=%d", err, version, count)
	}
	for _, q := range []string{"UPDATE " + schema + ".store_profile_commands SET result_name='tampered'", "DELETE FROM " + schema + ".store_profile_commands"} {
		if _, err = db.ExecContext(ctx, q); err == nil {
			t.Fatal("immutable command mutation accepted")
		}
	}
	t.Logf("profile version=%d commands=%d fresh=%d concurrent=%d", version, count, fresh, workers)

	// A lost Identity owner is not a revoked session. Before commit it
	// must abort without a durable effect; after commit the result is unknown.
	originalActor := identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}
	fourth := MerchantStoreProfileChange{OperationID: "profile-operation-004", ExpectedVersion: 3, Name: "Recovered draft", Description: description}
	fourthBody, err := json.Marshal(fourth)
	if err != nil {
		t.Fatal(err)
	}
	assertDurable := func(t *testing.T, wantVersion, wantCount int) {
		t.Helper()
		var version, count int
		if err := db.QueryRowContext(ctx, "SELECT profile_version,(SELECT count(*) FROM "+schema+".store_profile_commands) FROM "+schema+".stores WHERE id='store-a'").Scan(&version, &count); err != nil || version != wantVersion || count != wantCount {
			t.Fatalf("authority failure changed durable outcome: version=%d commands=%d err=%v", version, count, err)
		}
	}
	for _, tc := range []struct {
		name, method, body string
		failAt             int
		actor              identityaccess.VerifiedActor
		failure            error
		status             int
		code               string
		version, count     int
	}{
		{"read unavailable", "GET", "", 2, identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable, 503, "IDENTITY_OWNER_UNAVAILABLE", 3, 2},
		{"read revoked", "GET", "", 2, identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized, 401, "UNAUTHENTICATED", 3, 2},
		{"read switched actor", "GET", "", 2, identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}, nil, 401, "UNAUTHENTICATED", 3, 2},
		{"stale denial unavailable", "PATCH", strings.Replace(change, "operation-001", "operation-005", 1), 2, identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable, 503, "IDENTITY_OWNER_UNAVAILABLE", 3, 2},
		{"conflict denial unavailable", "PATCH", strings.Replace(change, description, "different", 1), 2, identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable, 503, "IDENTITY_OWNER_UNAVAILABLE", 3, 2},
		{"replay unavailable", "PATCH", change, 2, identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable, 503, "IDENTITY_OWNER_UNAVAILABLE", 3, 2},
		{"write unavailable", "PATCH", string(fourthBody), 2, identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable, 503, "IDENTITY_OWNER_UNAVAILABLE", 3, 2},
		{"write switched actor", "PATCH", string(fourthBody), 2, identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}, nil, 401, "UNAUTHENTICATED", 3, 2},
		{"committed result unavailable", "PATCH", string(fourthBody), 3, identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable, 503, "OPERATION_RESULT_UNKNOWN", 4, 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &profileRecheckIdentity{fakeIdentity: fakeIdentity{actor: originalActor}, failAt: tc.failAt, current: tc.actor, failure: tc.failure}
			registrar, err := NewLifecycle(identity, grants)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(tc.method, "/v1/stores/store-a/profile", strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("token"))
			if tc.method != "GET" {
				req.Header.Set("Content-Type", "application/json")
			}
			w := httptest.NewRecorder()
			NewMerchantStoreProfileHandler(registrar).ServeHTTP(w, req)
			var failure map[string]string
			if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &failure) != nil || len(failure) != 1 || failure["code"] != tc.code || identity.calls != tc.failAt {
				t.Errorf("authority response status=%d calls=%d body=%s", w.Code, identity.calls, w.Body.String())
			}
			assertDurable(t, tc.version, tc.count)
		})
	}
	if err := json.Unmarshal(call("PATCH", "store-a", string(fourthBody), 200), &replay); err != nil || !replay.Replay || replay.Profile.Version != 4 || replay.Profile.Name != fourth.Name {
		t.Fatalf("unknown committed result did not recover original receipt: %+v %v", replay, err)
	}
	assertDurable(t, 4, 3)
	t.Run("durable history admission", testStoreProfileDurableHistoryAdmission)
}

type profileRecheckIdentity struct {
	fakeIdentity
	calls, failAt int
	current       identityaccess.VerifiedActor
	failure       error
}

func (i *profileRecheckIdentity) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if i.calls >= i.failAt {
		return i.current, i.failure
	}
	return i.fakeIdentity.ResolveCurrentSession(ctx, token)
}

func testStoreProfileDurableHistoryAdmission(t *testing.T) {
	db, ctx, schema, _ := testfixture.MerchantFixture(t, "profile_history", 45*time.Second)
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO " + schema + ".service_cities(id,active) VALUES('sanaa',true)")
	exec("INSERT INTO " + schema + ".verticals(id,active) VALUES('grocery',true)")
	stores := schema + ".stores"
	commands := schema + ".store_profile_commands"
	exec("INSERT INTO " + stores + "(id,owner_actor_id,city_id,vertical_id,relation,name) VALUES('store-a','merchant-a','sanaa','grocery','DIRECT','Original')")
	reject := func(name string, statements ...string) {
		t.Run(name, func(t *testing.T) {
			tx, err := db.BeginTx(ctx, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer tx.Rollback()
			for _, statement := range statements {
				if _, err = tx.ExecContext(ctx, statement); err != nil {
					break
				}
			}
			if err == nil {
				err = tx.Commit()
			}
			if err == nil {
				t.Errorf("invalid profile history committed")
			}
		})
	}
	for _, value := range []string{"", "a", "a b", "\u00a0a", "a\u3000", "a\u0085b", "\ufeff", "e\u0301", "\u00e9", strings.Repeat("\u0639", 120), strings.Repeat("\u0639", 121), strings.Repeat("\U0001f600", 120), strings.Repeat("\U0001f600", 121), strings.Repeat("a", 1000), strings.Repeat("a", 1001)} {
		for _, bounds := range [][2]int{{1, 120}, {0, 1000}} {
			var actual bool
			if err := db.QueryRowContext(ctx, "SELECT "+schema+".valid_store_profile_text($1,$2,$3)", value, bounds[0], bounds[1]).Scan(&actual); err != nil || actual != validProfileText(value, bounds[0], bounds[1]) {
				t.Errorf("profile Unicode domain mismatch %q: got %t error %v", value, actual, err)
			}
		}
	}
	reject("unlogged-update", "UPDATE "+stores+" SET name='Unlogged',profile_version=2 WHERE id='store-a'")
	reject("audit-only", "INSERT INTO "+commands+"(actor_id,operation_id,store_id,expected_version,result_version,old_name,old_description,result_name,result_description) VALUES('merchant-a','audit-only','store-a',1,2,'Original','','Fabricated','')")
	reject("false-before-snapshot", "UPDATE "+stores+" SET name='New',profile_version=2 WHERE id='store-a'", "INSERT INTO "+commands+"(actor_id,operation_id,store_id,expected_version,result_version,old_name,old_description,result_name,result_description) VALUES('merchant-a','false-before','store-a',1,2,'Fabricated','','New','')")
	reject("foreign-actor", "UPDATE "+stores+" SET name='New',profile_version=2 WHERE id='store-a'", "INSERT INTO "+commands+"(actor_id,operation_id,store_id,expected_version,result_version,old_name,old_description,result_name,result_description) VALUES('merchant-b','foreign-actor','store-a',1,2,'Original','','New','')")
	reject("published-change", "UPDATE "+stores+" SET published=true WHERE id='store-a'", "UPDATE "+stores+" SET published=false,name='New',profile_version=2 WHERE id='store-a'", "INSERT INTO "+commands+"(actor_id,operation_id,store_id,expected_version,result_version,old_name,old_description,result_name,result_description) VALUES('merchant-a','published-change','store-a',1,2,'Original','','New','')")
	reject("initial-version", "INSERT INTO "+stores+"(id,owner_actor_id,city_id,vertical_id,relation,name,profile_version) VALUES('forged','merchant-a','sanaa','grocery','DIRECT','Forged',4)")
	reject("edge-whitespace", "INSERT INTO "+stores+"(id,owner_actor_id,city_id,vertical_id,relation,name) VALUES('invalid','merchant-a','sanaa','grocery','DIRECT',' Invalid')")
	reject("control-description", "INSERT INTO "+stores+"(id,owner_actor_id,city_id,vertical_id,relation,name,description) VALUES('invalid-description','merchant-a','sanaa','grocery','DIRECT','Valid',chr(133))")
	var name string
	var version, count int
	if err := db.QueryRowContext(ctx, "SELECT name,profile_version,(SELECT count(*) FROM "+commands+") FROM "+stores+" WHERE id='store-a'").Scan(&name, &version, &count); err != nil || name != "Original" || version != 1 || count != 0 {
		t.Fatalf("invalid durable effect: %s %d %d %v", name, version, count, err)
	}
}
