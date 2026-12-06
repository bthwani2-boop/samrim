package stores

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type merchantStoreListFake struct {
	calls  int
	owner  string
	fail   error
	result *[]MerchantStore
}

func (g *merchantStoreListFake) ListOwnedMerchantStores(_ context.Context, actor string) ([]MerchantStore, error) {
	g.calls++
	g.owner = actor
	if g.fail != nil {
		return nil, g.fail
	}
	if g.result != nil {
		return *g.result, nil
	}
	return []MerchantStore{{ID: "store-one", Name: "Own Store", Relation: "MARKETPLACE", Published: false}}, nil
}

func TestMerchantStoreStandingFailClosedAndOwnerScoped(t *testing.T) {
	for _, tc := range []struct {
		name   string
		role   identityaccess.ActorRole
		denied bool
		want   error
		calls  int
	}{
		{"verified merchant", identityaccess.MerchantRole, false, nil, 1},
		{"customer cannot query Store ownership", "CUSTOMER", false, identityaccess.ErrForbidden, 0},
		{"captain cannot query Store ownership", "CAPTAIN", false, identityaccess.ErrForbidden, 0},
		{"operator role is not Store owner", identityaccess.OperatorRole, false, identityaccess.ErrForbidden, 0},
		{"revoked merchant", "MERCHANT", true, identityaccess.ErrUnauthorized, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			grant := &merchantStoreListFake{}
			standing, err := listMerchantStores(context.Background(), "current-opaque-token", fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "actor-a", Role: tc.role}, denied: tc.denied}, grant)
			if !errors.Is(err, tc.want) || grant.calls != tc.calls {
				t.Fatalf("standing=%+v err=%v calls=%d", standing, err, grant.calls)
			}
			if tc.want == nil && (standing.ActorID != "actor-a" || len(standing.Stores) != 1 || standing.Stores[0].ID != "store-one" || grant.owner != "actor-a") {
				t.Fatalf("owner scope lost: %+v owner=%q", standing, grant.owner)
			}
		})
	}
	grant := &merchantStoreListFake{fail: errors.New("database offline")}
	if _, err := listMerchantStores(context.Background(), "current-opaque-token", fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "actor-a", Role: identityaccess.MerchantRole}}, grant); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("DB outage must fail closed: %v", err)
	}
	if _, err := listMerchantStores(context.Background(), "current-opaque-token", fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "actor-a", Role: identityaccess.MerchantRole}}, nil); !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) {
		t.Fatalf("missing canonical DSH reader must fail closed: %v", err)
	}
}

func TestMerchantStoreStandingHTTP(t *testing.T) {
	grant := &merchantStoreListFake{}
	handler := NewMerchantStandingHandler(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "actor-a", Role: identityaccess.MerchantRole}}, grant)
	for _, tc := range []struct {
		name, authorization string
		status              int
	}{
		{"current merchant", "Bearer " + testfixture.Bearer("opaque-merchant"), 200},
		{"missing bearer", "", 401},
		{"duplicate bearer", "Bearer " + testfixture.Bearer("opaque-merchant"), 401},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/v1/stores/mine", nil)
			if tc.authorization != "" {
				req.Header.Add("Authorization", tc.authorization)
			}
			if tc.name == "duplicate bearer" {
				req.Header.Add("Authorization", tc.authorization)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != tc.status || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d want=%d headers=%v", rec.Code, tc.status, rec.Header())
			}
			if tc.status == 200 {
				var standing MerchantStoreStanding
				if err := json.Unmarshal(rec.Body.Bytes(), &standing); err != nil || standing.ActorID != "actor-a" || len(standing.Stores) != 1 {
					t.Fatalf("invalid owner JSON: %s err=%v", rec.Body.String(), err)
				}
			}
		})
	}
}

func TestMerchantStandingActorRepresentation(t *testing.T) {
	for _, tc := range []struct {
		name, actor string
		valid       bool
	}{
		{"ordinary", "actor-a", true},
		{"128 UTF8 bytes", strings.Repeat("م", 64), true},
		{"BOM prefix", "\uFEFFactor", true},
		{"130 UTF8 bytes", strings.Repeat("م", 65), false},
		{"embedded control", "a\x00b", false},
		{"invalid UTF8", string([]byte{0xff}), false},
		{"edge whitespace", "\u0085actor", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			grant := &merchantStoreListFake{}
			standing, err := listMerchantStores(context.Background(), "fixture-token", fakeIdentity{actor: identityaccess.VerifiedActor{Subject: tc.actor, Role: identityaccess.MerchantRole}}, grant)
			if tc.valid {
				if err != nil || standing.ActorID != tc.actor || grant.calls != 1 || grant.owner != tc.actor {
					t.Fatalf("valid actor not preserved: calls=%d err=%v", grant.calls, err)
				}
			} else if !errors.Is(err, identityaccess.ErrUnauthorized) || grant.calls != 0 {
				t.Fatalf("invalid actor reached Store reader: calls=%d err=%v", grant.calls, err)
			}
		})
	}
}

func TestMerchantStandingBoundsAndEmptyProjection(t *testing.T) {
	for _, count := range []int{0, 100, 101} {
		stores := make([]MerchantStore, count)
		for i := range stores {
			stores[i] = MerchantStore{ID: fmt.Sprintf("store-%d", i), Name: "Valid store", Relation: "DIRECT"}
		}
		if count == 0 {
			stores = nil
		}
		grant := &merchantStoreListFake{result: &stores}
		standing, err := listMerchantStores(context.Background(), "fixture-token", fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "actor-a", Role: identityaccess.MerchantRole}}, grant)
		if count > 100 {
			if !errors.Is(err, storeaccess.ErrStoreOwnerUnavailable) || standing.ActorID != "" || standing.Stores != nil {
				t.Fatalf("oversize returned partial projection: %+v %v", standing, err)
			}
		} else if err != nil || standing.Stores == nil || len(standing.Stores) != count {
			t.Fatalf("count=%d standing=%+v error=%v", count, standing, err)
		}
	}
}

func TestMerchantStandingRejectsInvalidRowsBeforePublication(t *testing.T) {
	good := MerchantStore{ID: "store-a", Name: "Valid store", Relation: "DIRECT"}
	invalid := []MerchantStore{
		{ID: "../other", Name: "Valid", Relation: "DIRECT"},
		{ID: "store-b", Name: "a\u0085b", Relation: "DIRECT"},
		{ID: "store-b", Name: "\u3000", Relation: "DIRECT"},
		{ID: "store-b", Name: strings.Repeat("a", 121), Relation: "DIRECT"},
		{ID: "store-b", Name: string([]byte{0xff}), Relation: "DIRECT"},
		{ID: "store-b", Name: "Valid", Relation: "UNKNOWN"},
		good,
	}
	for _, bad := range invalid {
		rows := []MerchantStore{good, bad}
		reader := &merchantStoreListFake{result: &rows}
		handler := NewMerchantStandingHandler(fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "actor-a", Role: identityaccess.MerchantRole}}, reader)
		req := httptest.NewRequest(http.MethodGet, "/v1/stores/mine", nil)
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic-merchant"))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != 503 || strings.Contains(rec.Body.String(), "Valid store") {
			t.Errorf("invalid row %q admitted: %d %s", bad.Name, rec.Code, rec.Body.String())
		}
	}
}

type merchantStandingRecheckIdentity struct {
	fakeIdentity
	calls      int
	finalActor identityaccess.VerifiedActor
	finalError error
}

func (i *merchantStandingRecheckIdentity) ResolveCurrentSession(ctx context.Context, token string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if i.calls == 1 {
		return i.fakeIdentity.ResolveCurrentSession(ctx, token)
	}
	return i.finalActor, i.finalError
}

func TestMerchantStandingRechecksAuthorityAfterRead(t *testing.T) {
	const privateName = "Private synthetic Store"
	original := identityaccess.VerifiedActor{Subject: "actor-a", Role: identityaccess.MerchantRole}
	for _, tc := range []struct {
		name    string
		current identityaccess.VerifiedActor
		failure error
		status  int
		code    string
	}{
		{"unchanged", original, nil, 200, ""},
		{"revoked", identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized, 401, "UNAUTHENTICATED"},
		{"other actor", identityaccess.VerifiedActor{Subject: "actor-b", Role: identityaccess.MerchantRole}, nil, 401, "UNAUTHENTICATED"},
		{"other role", identityaccess.VerifiedActor{Subject: "actor-a", Role: identityaccess.OperatorRole}, nil, 401, "UNAUTHENTICATED"},
		{"invalid actor", identityaccess.VerifiedActor{Subject: "", Role: identityaccess.MerchantRole}, nil, 401, "UNAUTHENTICATED"},
		{"identity unavailable", identityaccess.VerifiedActor{}, identityaccess.ErrIdentityUnavailable, 503, "IDENTITY_OWNER_UNAVAILABLE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &merchantStandingRecheckIdentity{fakeIdentity: fakeIdentity{actor: original}, finalActor: tc.current, finalError: tc.failure}
			stores := []MerchantStore{{ID: "store-one", Name: privateName, Relation: "DIRECT"}}
			reader := &merchantStoreListFake{result: &stores}
			handler := NewMerchantStandingHandler(identity, reader)
			req := httptest.NewRequest(http.MethodGet, "/v1/stores/mine", nil)
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic-merchant"))
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != tc.status || identity.calls != 2 || reader.calls != 1 || reader.owner != original.Subject {
				t.Fatalf("status=%d calls=%d reads=%d owner=%q body=%s", w.Code, identity.calls, reader.calls, reader.owner, w.Body.String())
			}
			if w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("private response must not be cached")
			}
			if tc.status == 200 {
				var standing MerchantStoreStanding
				if json.Unmarshal(w.Body.Bytes(), &standing) != nil || standing.ActorID != original.Subject || len(standing.Stores) != 1 || standing.Stores[0] != stores[0] {
					t.Fatalf("wrong admitted projection: %s", w.Body.String())
				}
			} else {
				var failure map[string]string
				if json.Unmarshal(w.Body.Bytes(), &failure) != nil || len(failure) != 1 || failure["code"] != tc.code || strings.Contains(w.Body.String(), privateName) {
					t.Fatalf("wrong refusal or private data: %s", w.Body.String())
				}
			}
		})
	}
}

type scopedMerchantDirectoryIdentity struct {
	fakeIdentity
	resolutions int
	revoke      bool
}

func (i *scopedMerchantDirectoryIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
	i.resolutions++
	if token != strings.Repeat("A", 91) || operation != "listCurrentMerchantStores" {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	if i.revoke && i.resolutions == 2 {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	return i.actor, nil
}

func TestMerchantDirectoryGrantRechecksOwnerAndCannotSelectActor(t *testing.T) {
	for _, tc := range []struct {
		mode                       string
		status, resolutions, reads int
	}{
		{"valid", 200, 2, 1}, {"revoked", 401, 2, 1}, {"foreign-role", 403, 1, 0},
		{"foreign-query", 400, 0, 0}, {"cookie", 403, 0, 0}, {"foreign-origin", 403, 0, 0},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			identity := &scopedMerchantDirectoryIdentity{fakeIdentity: fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}, revoke: tc.mode == "revoked"}
			if tc.mode == "foreign-role" {
				identity.actor.Role = identityaccess.OperatorRole
			}
			reader := &merchantStoreListFake{}
			url := "/v1/stores/mine"
			if tc.mode == "foreign-query" {
				url += "?actorId=other"
			}
			req := httptest.NewRequest("GET", url, nil)
			req.Header.Set("Authorization", "Bearer "+strings.Repeat("A", 91))
			if tc.mode == "cookie" {
				req.Header.Set("Cookie", "session=synthetic")
			}
			if tc.mode == "foreign-origin" {
				req.Header.Set("Origin", "http://foreign.invalid")
			}
			rec := httptest.NewRecorder()
			NewMerchantStandingHandler(identity, reader).ServeHTTP(rec, req)
			if rec.Code != tc.status || identity.resolutions != tc.resolutions || reader.calls != tc.reads {
				t.Fatalf("status=%d resolutions=%d reads=%d body=%s", rec.Code, identity.resolutions, reader.calls, rec.Body.String())
			}
			if rec.Code == 200 && reader.owner != "merchant-a" {
				t.Fatal("directory scope changed")
			}
			if rec.Code != 200 && strings.Contains(rec.Body.String(), "store-one") {
				t.Fatal("denial leaked directory")
			}
		})
	}
}
