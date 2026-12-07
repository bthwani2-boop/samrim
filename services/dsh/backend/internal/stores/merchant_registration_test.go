package stores

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func merchantRegisterFixture() MerchantRegistrationRequest {
	lat, lon := 15.3694, 44.1910
	return MerchantRegistrationRequest{
		OperationID: "registration-merchant-a-001", Name: "My Sana'a Shop",
		CityID: "sanaa", VerticalID: "grocery", Relation: "MARKETPLACE",
		Latitude: &lat, Longitude: &lon, PolicyVersion: 1,
		TermsVersion: "merchant-terms-v1", AcceptedTerms: true,
	}
}

func TestMerchantStoreRegistrationInputAndAuthorization(t *testing.T) {
	good := merchantRegisterFixture()
	if err := validateMerchantRegistration(good); err != nil {
		t.Fatal(err)
	}
	for _, mutate := range []func(*MerchantRegistrationRequest){
		func(v *MerchantRegistrationRequest) { v.Name = "  " },
		func(v *MerchantRegistrationRequest) { v.OperationID = "x" },
		func(v *MerchantRegistrationRequest) { v.CityID = "../sanaa" },
		func(v *MerchantRegistrationRequest) { v.VerticalID = "" },
		func(v *MerchantRegistrationRequest) { v.Relation = "PARTNER" },
		func(v *MerchantRegistrationRequest) { v.Latitude = nil },
		func(v *MerchantRegistrationRequest) { v.Longitude = nil },
		func(v *MerchantRegistrationRequest) { x := 91.0; v.Latitude = &x },
		func(v *MerchantRegistrationRequest) { v.PolicyVersion = 0 },
		func(v *MerchantRegistrationRequest) { v.TermsVersion = "" },
		func(v *MerchantRegistrationRequest) { v.AcceptedTerms = false },
		func(v *MerchantRegistrationRequest) { v.Name = "\nmalformed" },
	} {
		sample := good
		mutate(&sample)
		if !errors.Is(validateMerchantRegistration(sample), storeaccess.ErrRegistrationInvalid) {
			t.Fatalf("invalid Store request passed: %+v", sample)
		}
	}
	customer := &Lifecycle{identity: fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "customer", Role: "CUSTOMER"}}}
	if _, err := storeaccess.NativeMerchantActor(customer.identity, "token")(context.Background()); !errors.Is(err, identityaccess.ErrForbidden) {
		t.Fatalf("Customer role could register Store: %v", err)
	}
	merchant := &Lifecycle{identity: fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}}
	if _, err := storeaccess.NativeMerchantActor(merchant.identity, "token")(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := storeaccess.NativeMerchantActor(merchant.identity, "")(context.Background()); !errors.Is(err, identityaccess.ErrUnauthorized) {
		t.Fatalf("missing bearer: %v", err)
	}
}

func TestMerchantRegistrationHTTPRejectsMalformedAndForgedRequests(t *testing.T) {
	service := &Lifecycle{identity: fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}}
	handler := NewMerchantRegistrationHandler(service)
	invoke := func(method, path, body string, headers map[string]string) int {
		t.Helper()
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		for k, v := range headers {
			r.Header.Set(k, v)
		}
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, r)
		if recorder.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("owner response must disable caching")
		}
		return recorder.Code
	}
	if got := invoke("GET", "/v1/stores/registration-options", "", nil); got != 401 {
		t.Fatalf("anonymous GET = %d", got)
	}
	if got := invoke("GET", "/v1/store-registration-receipts/registration-merchant-a-001", "", nil); got != 401 {
		t.Fatalf("anonymous receipt GET = %d", got)
	}
	if got := invoke("POST", "/v1/stores", "", nil); got != 401 {
		t.Fatalf("anonymous POST = %d", got)
	}
	auth := map[string]string{"Authorization": "Bearer " + testfixture.Bearer("synthetic-merchant"), "Content-Type": "application/json"}
	if got := invoke("POST", "/v1/stores", `{"unknown":"field"}`, auth); got != 400 {
		t.Fatalf("unknown body = %d", got)
	}
	if got := invoke("POST", "/v1/stores", `{"operationId":"registration-merchant-a-001","cityId":"sanaa","acceptedTerms":true}`, auth); got != 400 {
		t.Fatalf("incomplete body = %d", got)
	}
	if got := invoke("POST", "/v1/stores?actorId=other", "{}", auth); got != 403 {
		t.Fatalf("query injection = %d", got)
	}
	cross := map[string]string{"Authorization": "Bearer " + testfixture.Bearer("synthetic-merchant"), "Content-Type": "application/json", "Origin": "https://evil.invalid"}
	if got := invoke("POST", "/v1/stores", "{}", cross); got != 403 {
		t.Fatalf("cross-origin = %d", got)
	}
	if got := invoke("GET", "/v1/stores/registration-options?actorId=other", "", auth); got != 400 {
		t.Fatalf("private query = %d", got)
	}
}

type registrationAuthorityIdentity struct {
	fakeIdentity
	calls, failAt int
	failure       error
	replacement   bool
}

func (i *registrationAuthorityIdentity) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if i.calls >= i.failAt {
		if i.replacement {
			return identityaccess.VerifiedActor{Subject: "merchant-other", Role: identityaccess.MerchantRole}, nil
		}
		return identityaccess.VerifiedActor{}, i.failure
	}
	return i.fakeIdentity.ResolveCurrentSession(ctx, token)
}

func verifyRegistrationAuthority(t *testing.T, ctx context.Context, db, independent *sql.DB, schema string, grants *PostgresRepository) {
	t.Helper()
	if _, err := db.ExecContext(ctx, "UPDATE "+schema+".store_registration_policies SET enabled=true,version=3 WHERE city_id='sanaa' AND relation='MARKETPLACE'"); err != nil {
		t.Fatal(err)
	}
	actor := identityaccess.VerifiedActor{Subject: "merchant-authority", Role: identityaccess.MerchantRole}
	current := fakeIdentity{actor: actor}
	makeRegistrar := func(identity identityaccess.Sessions) *Lifecycle {
		s, err := NewLifecycle(identity, grants)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	checkCount := func(op string, want int) {
		t.Helper()
		var commands, stores int
		err := independent.QueryRowContext(ctx, "SELECT count(c.store_id),count(s.id) FROM "+schema+".store_registration_commands c JOIN "+schema+".stores s ON s.id=c.store_id WHERE c.actor_id=$1 AND c.operation_id=$2 AND s.owner_actor_id=$1", actor.Subject, op).Scan(&commands, &stores)
		if err != nil || commands != want || stores != want {
			t.Errorf("operation %s durable commands=%d stores=%d want=%d err=%v", op, commands, stores, want, err)
		}
	}
	for _, tc := range []struct {
		name        string
		failAt      int
		failure     error
		replacement bool
		want        error
		durable     int
	}{
		{"revoked-before-commit", 2, identityaccess.ErrUnauthorized, false, identityaccess.ErrUnauthorized, 0},
		{"replaced-before-commit", 2, nil, true, identityaccess.ErrUnauthorized, 0},
		{"identity-outage-before-commit", 2, identityaccess.ErrIdentityUnavailable, false, identityaccess.ErrIdentityUnavailable, 0},
		{"revoked-after-commit", 3, identityaccess.ErrUnauthorized, false, storeaccess.ErrUnknownResult, 1},
		{"replaced-after-commit", 3, nil, true, storeaccess.ErrUnknownResult, 1},
		{"identity-outage-after-commit", 3, identityaccess.ErrIdentityUnavailable, false, storeaccess.ErrUnknownResult, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &registrationAuthorityIdentity{fakeIdentity: current, failAt: tc.failAt, failure: tc.failure, replacement: tc.replacement}
			input := merchantRegisterFixture()
			input.OperationID = "registration-" + tc.name
			input.PolicyVersion = 3
			got, err := makeRegistrar(identity).Register(ctx, "synthetic", input)
			if !errors.Is(err, tc.want) || got != (MerchantRegistrationResult{}) {
				t.Errorf("released invalid authority: calls=%d result=%+v err=%v want=%v", identity.calls, got, err, tc.want)
			}
			checkCount(input.OperationID, tc.durable)
			if tc.durable == 1 {
				stable := makeRegistrar(current)
				replay, err := stable.Register(ctx, "synthetic", input)
				if err != nil || !replay.Replay || replay.Store.ID == "" {
					t.Errorf("same-operation recovery failed: %+v %v", replay, err)
				}
				checkCount(input.OperationID, 1)
				revoked := &registrationAuthorityIdentity{fakeIdentity: current, failAt: 2, failure: identityaccess.ErrUnauthorized}
				if result, err := makeRegistrar(revoked).Register(ctx, "synthetic", input); !errors.Is(err, identityaccess.ErrUnauthorized) || result != (MerchantRegistrationResult{}) {
					t.Errorf("revoked replay leaked: %+v %v", result, err)
				}
				conflict := input
				conflict.Name = "Different payload"
				revoked = &registrationAuthorityIdentity{fakeIdentity: current, failAt: 2, failure: identityaccess.ErrUnauthorized}
				if result, err := makeRegistrar(revoked).Register(ctx, "synthetic", conflict); !errors.Is(err, identityaccess.ErrUnauthorized) || result != (MerchantRegistrationResult{}) {
					t.Errorf("revoked conflict leaked: %+v %v", result, err)
				}
				checkCount(input.OperationID, 1)
			}
		})
	}
	identity := &registrationAuthorityIdentity{fakeIdentity: current, failAt: 2, failure: identityaccess.ErrUnauthorized}
	if options, err := makeRegistrar(identity).Options(ctx, "synthetic"); !errors.Is(err, identityaccess.ErrUnauthorized) || options.Choices != nil || options.Verticals != nil {
		t.Errorf("revoked options leaked: %+v %v", options, err)
	}
}

func TestMerchantStoreRegistrationIsolatedPostgresDurability(t *testing.T) {
	db, ctx, schema, dsn := testfixture.MerchantFixture(t, "registration", 45*time.Second)
	db.SetMaxOpenConns(15)
	var err error

	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+".service_cities(id,active) VALUES('sanaa',true)"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+".verticals(id,active) VALUES('grocery',true)"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+".store_registration_terms(version,body) VALUES('merchant-terms-v1','Isolated Store registration terms; no financial or publication activation')"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, `INSERT INTO `+schema+`.store_registration_policies
      (city_id,relation,version,enabled,terms_version,changed_by_actor) VALUES
      ('sanaa','MARKETPLACE',1,true,'merchant-terms-v1','isolated-operator'),
      ('sanaa','DIRECT',1,false,'merchant-terms-v1','isolated-operator')`); err != nil {
		t.Fatal(err)
	}
	grants, err := NewPostgresRepository(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	first, err := NewLifecycle(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, grants)
	if err != nil {
		t.Fatal(err)
	}
	options, err := first.Options(ctx, "synthetic")
	if err != nil || len(options.Choices) != 1 || len(options.Verticals) != 1 ||
		options.Choices[0].CityID != "sanaa" || options.Choices[0].Relation != "MARKETPLACE" {
		t.Fatalf("options must match live DSH policy: %+v %v", options, err)
	}
	// A policy alone is not a usable registration option when the catalog
	// has no eligible commercial activity. Re-enabling an activity restores it.
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".verticals SET active=false WHERE id='grocery'"); err != nil {
		t.Fatal(err)
	}
	empty, err := first.Options(ctx, "synthetic")
	if err != nil || len(empty.Choices) != 0 || len(empty.Verticals) != 0 {
		t.Fatalf("registration without active activities must be closed: %+v %v", empty, err)
	}
	if _, err = first.Register(ctx, "synthetic", merchantRegisterFixture()); !errors.Is(err, storeaccess.ErrRegistrationClosed) {
		t.Fatalf("inactive activity admitted: %v", err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".verticals SET active=true WHERE id='grocery'"); err != nil {
		t.Fatal(err)
	}
	options, err = first.Options(ctx, "synthetic")
	if err != nil || len(options.Choices) != 1 || len(options.Verticals) != 1 {
		t.Fatalf("registration must recover with an active activity: %+v %v", options, err)
	}
	denied := merchantRegisterFixture()
	denied.Relation = "DIRECT"
	if _, err = first.Register(ctx, "synthetic", denied); !errors.Is(err, storeaccess.ErrRegistrationClosed) {
		t.Fatalf("disabled relation admitted: %v", err)
	}
	input := merchantRegisterFixture()
	var group sync.WaitGroup
	results := make(chan MerchantRegistrationResult, 12)
	failures := make(chan error, 12)
	for i := 0; i < 12; i++ {
		group.Add(1)
		go func() {
			defer group.Done()
			result, e := first.Register(ctx, "synthetic", input)
			if e != nil {
				failures <- e
				return
			}
			results <- result
		}()
	}
	group.Wait()
	close(results)
	close(failures)
	for e := range failures {
		t.Errorf("same-op retry under contention: %v", e)
	}
	var storeID string
	created, replays := 0, 0
	for item := range results {
		if item.Store.ID == "" || item.Store.Published {
			t.Fatalf("unsafe Store result: %+v", item)
		}
		if storeID != "" && item.Store.ID != storeID {
			t.Fatalf("duplicate Store: %+v", item)
		}
		storeID = item.Store.ID
		if item.Replay {
			replays++
		} else {
			created++
		}
	}
	if created != 1 || replays != 11 {
		t.Fatalf("one writer eleven replays required: created=%d replay=%d", created, replays)
	}
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	var owner, city, relation, terms string
	var published bool
	var latitude, longitude float64
	err = independent.QueryRowContext(ctx, `SELECT s.owner_actor_id,s.city_id,s.relation,s.published,
      s.latitude,s.longitude,c.terms_version FROM `+schema+`.stores s
      JOIN `+schema+`.store_registration_commands c ON c.store_id=s.id WHERE s.id=$1`, storeID).
		Scan(&owner, &city, &relation, &published, &latitude, &longitude, &terms)
	if err != nil || owner != "merchant-a" || city != "sanaa" || relation != "MARKETPLACE" ||
		published || terms != "merchant-terms-v1" || latitude != 15.3694 || longitude != 44.1910 {
		t.Fatalf("independent committed Store readback invalid: owner=%s city=%s relation=%s published=%v terms=%s %v",
			owner, city, relation, published, terms, err)
	}
	var count int
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".stores").Scan(&count); err != nil || count != 1 {
		t.Fatalf("exactly one Store required, count=%d err=%v", count, err)
	}
	other := input
	other.Name = "Changed payload"
	if _, err = first.Register(ctx, "synthetic", other); !errors.Is(err, storeaccess.ErrOperationConflict) {
		t.Fatalf("same idempotency key changed payload: %v", err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".store_registration_policies SET enabled=false,version=2 WHERE city_id='sanaa' AND relation='MARKETPLACE'"); err != nil {
		t.Fatal(err)
	}
	replay, err := first.Register(ctx, "synthetic", input)
	if err != nil || !replay.Replay || replay.Store.ID != storeID {
		t.Fatalf("same command must reconcile after policy close: %+v %v", replay, err)
	}
	readReceipt := func(registrar *Lifecycle, operation string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/store-registration-receipts/"+operation, nil)
		r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		w := httptest.NewRecorder()
		NewMerchantRegistrationHandler(registrar).ServeHTTP(w, r)
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("receipt must not be cached")
		}
		return w
	}
	receiptResponse := readReceipt(first, input.OperationID)
	var receipt MerchantRegistrationReceipt
	if receiptResponse.Code != 200 || json.Unmarshal(receiptResponse.Body.Bytes(), &receipt) != nil ||
		receipt.OperationID != input.OperationID || receipt.Store.ID != storeID {
		t.Fatalf("committed receipt unavailable after policy close: %d %s", receiptResponse.Code, receiptResponse.Body.String())
	}
	// An otherwise valid schema on a contaminated pooled connection cannot
	// expose options, accept a mutation/replay, or disclose a durable receipt.
	shadow, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer shadow.Close()
	shadow.SetMaxOpenConns(1)
	shadowRepo, err := NewPostgresRepository(shadow, schema)
	if err != nil {
		t.Fatal(err)
	}
	shadowLifecycle, err := NewLifecycle(first.identity, shadowRepo)
	if err != nil {
		t.Fatal(err)
	}
	var pathBefore, pathAfter string
	if err = shadow.QueryRowContext(ctx, "SHOW search_path").Scan(&pathBefore); err != nil {
		t.Fatal(err)
	}
	if result, err := shadowLifecycle.Receipt(ctx, "synthetic", input.OperationID); err != nil || result.Store.ID != storeID {
		t.Fatalf("clean receipt: %+v %v", result, err)
	}
	if err = shadow.QueryRowContext(ctx, "SHOW search_path").Scan(&pathAfter); err != nil || pathBefore != pathAfter {
		t.Fatalf("namespace leaked: %v", err)
	}
	if _, err = shadow.ExecContext(ctx, "CREATE TEMP TABLE registration_shadow_probe (id integer)"); err != nil {
		t.Fatal(err)
	}
	if _, err = shadowLifecycle.Options(ctx, "synthetic"); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("contaminated options: %v", err)
	}
	if _, err = shadowLifecycle.Register(ctx, "synthetic", input); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("contaminated replay: %v", err)
	}
	if _, err = shadowLifecycle.Receipt(ctx, "synthetic", input.OperationID); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("contaminated receipt: %v", err)
	}
	if err = shadow.QueryRowContext(ctx, "SHOW search_path").Scan(&pathAfter); err != nil || pathBefore != pathAfter {
		t.Fatalf("denied scope leaked: %v", err)
	}
	if err = independent.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_registration_commands").Scan(&count); err != nil || count != 1 {
		t.Fatalf("contamination changed command count: %d %v", count, err)
	}

	revoked, err := NewLifecycle(&testfixture.ChangingMerchantIdentity{}, grants)
	if err != nil {
		t.Fatal(err)
	}
	if response := readReceipt(revoked, input.OperationID); response.Code != 401 || strings.Contains(response.Body.String(), storeID) {
		t.Fatalf("revoked identity exposed receipt: %d", response.Code)
	}
	foreign, err := NewLifecycle(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}}, grants)
	if err != nil {
		t.Fatal(err)
	}
	absent := readReceipt(first, "registration-unknown-001")
	wrongActor := readReceipt(foreign, input.OperationID)
	if absent.Code != 404 || wrongActor.Code != 404 || absent.Body.String() != wrongActor.Body.String() ||
		!strings.Contains(absent.Body.String(), `"REGISTRATION_RECEIPT_NOT_FOUND"`) {
		t.Fatal("receipt absence and foreign actor must be indistinguishable")
	}
	if got := readReceipt(first, "bad"); got.Code != 400 {
		t.Fatalf("invalid operation receipt selector = %d", got.Code)
	}
	newInput := input
	newInput.OperationID = "registration-merchant-a-002"
	if _, err = first.Register(ctx, "synthetic", newInput); !errors.Is(err, storeaccess.ErrRegistrationClosed) {
		t.Fatalf("fresh registration must fail under closed policy: %v", err)
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".stores SET owner_actor_id='merchant-b' WHERE id=$1", storeID); err != nil {
		t.Fatal(err)
	}
	if transferred := readReceipt(first, input.OperationID); transferred.Code != 404 || transferred.Body.String() != absent.Body.String() {
		t.Fatal("former owner can enumerate transferred registration receipt")
	}
	if _, err = first.Register(ctx, "synthetic", input); !errors.Is(err, identityaccess.ErrForbidden) {
		t.Fatalf("former Store owner must not read transferred replay: %v", err)
	}
	if _, err = db.ExecContext(ctx, "DELETE FROM "+schema+".store_registration_commands WHERE actor_id='merchant-a'"); err == nil {
		t.Fatal("immutable registration acceptance was deleted")
	}
	remaining, err := grants.ListOwnedMerchantStores(ctx, "merchant-a")
	if err != nil || len(remaining) != 0 {
		t.Fatalf("transferred Store remains visible: %+v %v", remaining, err)
	}
	// Post-write HTTP response never substitutes for independent SQL readback.
	postBody, _ := json.Marshal(input)
	request := httptest.NewRequest(http.MethodPost, "/v1/stores", bytes.NewReader(postBody))
	request.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	NewMerchantRegistrationHandler(first).ServeHTTP(recorder, request)
	if recorder.Code != http.StatusForbidden {
		t.Fatalf("transferred Store replay expected forbidden, got %d", recorder.Code)
	}
	t.Run("registration authority", func(t *testing.T) { verifyRegistrationAuthority(t, ctx, db, independent, schema, grants) })
}
