package stores

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

func TestMerchantOwnedStoresRealPostgresAndHTTPReadback(t *testing.T) {
	db, ctx, schema, dsn := testfixture.MerchantFixture(t, "standing", 30*time.Second)
	db.SetMaxOpenConns(5)
	var err error

	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+".service_cities(id,active) VALUES('sanaa-merchant01',true)"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+".verticals(id,active) VALUES('grocery',true)"); err != nil {
		t.Fatal(err)
	}
	if _, err = db.ExecContext(ctx, `INSERT INTO `+schema+`.stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES
		('merchant-own-a','merchant-a','sanaa-merchant01','grocery','MARKETPLACE','Owned One',false),
		('merchant-own-b','merchant-a','sanaa-merchant01','grocery','DIRECT','Owned Two',true),
		('merchant-other','merchant-b','sanaa-merchant01','grocery','DIRECT','Unrelated Store',true)`); err != nil {
		t.Fatal(err)
	}
	grants, err := NewPostgresRepository(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	own, err := grants.ListOwnedMerchantStores(ctx, "merchant-a")
	if err != nil || len(own) != 2 || own[0].ID != "merchant-own-a" ||
		own[1].ID != "merchant-own-b" || own[0].Published ||
		!own[1].Published || own[1].Relation != "DIRECT" {
		t.Fatalf("owner readback leaked or lost canonical rows: %+v, %v", own, err)
	}
	if err = grants.RequireStoreAction(ctx, "merchant-a", "merchant-other", "store_operations"); !errors.Is(err, identityaccess.ErrForbidden) {
		t.Fatalf("cross-Store operation admitted: %v", err)
	}
	if err = grants.RequireStoreAction(ctx, "merchant-a", "merchant-own-a", "store_operations"); err != nil {
		t.Fatalf("actual Store owner denied: %v", err)
	}

	directoryIdentity := fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}
	handler := NewMerchantStandingHandler(directoryIdentity, grants)
	readHTTP := func(h http.Handler) (int, MerchantStoreStanding) {
		t.Helper()
		request := httptest.NewRequest(http.MethodGet, "/v1/stores/mine", nil)
		request.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic-session-01"))
		recorder := httptest.NewRecorder()
		h.ServeHTTP(recorder, request)
		if recorder.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("owner HTTP response must not be cached")
		}
		var body MerchantStoreStanding
		if recorder.Code == http.StatusOK {
			if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
		}
		return recorder.Code, body
	}
	if status, body := readHTTP(handler); status != http.StatusOK ||
		body.ActorID != "merchant-a" || len(body.Stores) != 2 {
		t.Fatalf("HTTP owner read status=%d standing=%+v", status, body)
	}
	for _, tc := range []struct {
		role   identityaccess.ActorRole
		denied bool
		want   int
	}{
		{role: "CUSTOMER", want: http.StatusForbidden},
		{role: identityaccess.OperatorRole, want: http.StatusForbidden},
		{role: identityaccess.MerchantRole, denied: true, want: http.StatusUnauthorized},
	} {
		guardedHandler := NewMerchantStandingHandler(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: tc.role}, denied: tc.denied}, grants)
		if status, _ := readHTTP(guardedHandler); status != tc.want {
			t.Fatalf("role %s denied=%v: HTTP %d wanted %d", tc.role, tc.denied, status, tc.want)
		}
	}

	// A completed ownership query cannot authorize release after session loss.
	for _, tc := range []struct {
		name       string
		finalActor identityaccess.VerifiedActor
		finalError error
		want       int
	}{
		{name: "revoked", finalError: identityaccess.ErrUnauthorized, want: http.StatusUnauthorized},
		{name: "changed", finalActor: identityaccess.VerifiedActor{Subject: "merchant-b", Role: identityaccess.MerchantRole}, want: http.StatusUnauthorized},
		{name: "unavailable", finalError: identityaccess.ErrIdentityUnavailable, want: http.StatusServiceUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &merchantStandingRecheckIdentity{
				fakeIdentity: fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}},
				finalActor:   tc.finalActor, finalError: tc.finalError,
			}
			status, body := readHTTP(NewMerchantStandingHandler(identity, grants))
			if status != tc.want || identity.calls != 2 || body.ActorID != "" || len(body.Stores) != 0 {
				t.Fatalf("session recheck status=%d calls=%d standing=%+v", status, identity.calls, body)
			}
		})
	}

	// Transfer ownership using a separate connection; read the durable DB state
	// back independently rather than trusting a simulated mutation response.
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".stores SET owner_actor_id='merchant-b' WHERE id='merchant-own-a'"); err != nil {
		t.Fatal(err)
	}
	independent, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer independent.Close()
	var persistedOwner string
	if err = independent.QueryRowContext(ctx, "SELECT owner_actor_id FROM "+schema+".stores WHERE id='merchant-own-a'").
		Scan(&persistedOwner); err != nil || persistedOwner != "merchant-b" {
		t.Fatalf("independent owner readback=%q err=%v", persistedOwner, err)
	}
	if status, body := readHTTP(handler); status != http.StatusOK ||
		len(body.Stores) != 1 || body.Stores[0].ID != "merchant-own-b" {
		t.Fatalf("transferred Store remained visible to former owner: status=%d %+v", status, body)
	}
	if err = grants.RequireStoreAction(ctx, "merchant-a", "merchant-own-a", "store_operations"); !errors.Is(err, identityaccess.ErrForbidden) {
		t.Fatalf("transferred Store operation remained authorized: %v", err)
	}
	if _, err = db.ExecContext(ctx, "INSERT INTO "+schema+`.stores(id,owner_actor_id,city_id,vertical_id,relation,name,published)
		SELECT 'merchant-overflow-'||i,'merchant-a','sanaa-merchant01','grocery','MARKETPLACE','Overflow',false
		FROM generate_series(1,101) AS i`); err != nil {
		t.Fatal(err)
	}
	if _, err = listMerchantStores(ctx, "synthetic-session-01", directoryIdentity, grants); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("over-limit canonical Store authority must fail closed: %v", err)
	}
}
