package policies

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type cityPolicyAuditIdentity struct {
	policyTestIdentity
	calls            int
	revokeAfterFirst bool
}

func (i *cityPolicyAuditIdentity) RequireOperatorPermission(_ context.Context, _ string, _ string, permission string) error {
	i.calls++
	if permission != "platform_policies" || (i.revokeAfterFirst && i.calls > 1) {
		return identityaccess.ErrForbidden
	}
	return nil
}

const cityAuditURL = "/v1/operators/cities/sanaa/store-availability-policy/history"

type cityPolicyAuditFixture struct {
	calls int
}

func (f *cityPolicyAuditFixture) ReadCityPolicy(ctx context.Context, city string) (CityPolicy, error) {
	return CityPolicy{}, storeaccess.ErrPolicyUnavailable
}
func (f *cityPolicyAuditFixture) ReadCityPolicyHistory(ctx context.Context, city string, limit int, before int64) (CityPolicyHistoryPage, error) {
	f.calls++
	return CityPolicyHistoryPage{CityID: city, Entries: []CityPolicy{}}, nil
}

func cityAuditRequest(h http.Handler, method, path, bearer string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, nil)
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+testfixture.Bearer(bearer))
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestCityPolicyHistoryAuthorizationAndCursor(t *testing.T) {
	for _, tc := range []struct {
		name, path, method, token string
		role                      identityaccess.ActorRole
		revoke                    bool
		want, reads               int
	}{
		{"authorized", cityAuditURL, "GET", "token", identityaccess.OperatorRole, false, 200, 1},
		{"authorized pagination", cityAuditURL + "?limit=2&beforeVersion=3", "GET", "token", identityaccess.OperatorRole, false, 200, 1},
		{"revoked paginated read", cityAuditURL + "?limit=2&beforeVersion=3", "GET", "token", identityaccess.OperatorRole, true, 403, 1},
		{"anonymous", cityAuditURL, "GET", "", identityaccess.OperatorRole, false, 401, 0},
		{"merchant", cityAuditURL, "GET", "token", identityaccess.MerchantRole, false, 403, 0},
		{"revoked after read", cityAuditURL, "GET", "token", identityaccess.OperatorRole, true, 403, 1},
		{"injected selector", cityAuditURL + "?actorId=other", "GET", "token", identityaccess.OperatorRole, false, 400, 0},
		{"oversized page", cityAuditURL + "?limit=51", "GET", "token", identityaccess.OperatorRole, false, 400, 0},
		{"duplicate cursor", cityAuditURL + "?beforeVersion=2&beforeVersion=3", "GET", "token", identityaccess.OperatorRole, false, 400, 0},
		{"head", cityAuditURL, "HEAD", "token", identityaccess.OperatorRole, false, 405, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := &cityPolicyAuditFixture{}
			identity := &cityPolicyAuditIdentity{policyTestIdentity: policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: tc.role}}, revokeAfterFirst: tc.revoke}
			h, err := MountCityPolicyRoutes(http.NewServeMux(), identity, fixture)
			if err != nil {
				t.Fatal(err)
			}
			w := cityAuditRequest(h, tc.method, tc.path, tc.token)
			if w.Code != tc.want || fixture.calls != tc.reads {
				t.Fatalf("status=%d reads=%d: %s", w.Code, fixture.calls, w.Body.String())
			}
			if w.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("cacheable audit")
			}
			if tc.want == 403 && strings.Contains(w.Body.String(), "entries") {
				t.Fatal("unauthorized audit exposed")
			}
		})
	}
}

func TestCityPolicyHistoryRealPostgres(t *testing.T) {
	db, ctx, schema, _ := testfixture.OrderabilityFixture(t, "history", 40*time.Second)
	if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".service_cities(id,active,timezone_name) VALUES('sanaa',true,'Asia/Aden'),('aden',true,'Asia/Aden')"); err != nil {
		t.Fatal(err)
	}
	source, err := NewPostgresPolicySource(db, schema)
	if err != nil {
		t.Fatal(err)
	}
	identity := &cityPolicyAuditIdentity{policyTestIdentity: policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}}
	h, err := MountCityPolicyRoutes(http.NewServeMux(), identity, source, source)
	if err != nil {
		t.Fatal(err)
	}
	read := func(path string) CityPolicyHistoryPage {
		t.Helper()
		w := cityAuditRequest(h, "GET", path, "token")
		if w.Code != 200 {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		var page CityPolicyHistoryPage
		if err = json.Unmarshal(w.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		return page
	}
	if empty := read(cityAuditURL); empty.CityID != "sanaa" || empty.Entries == nil || len(empty.Entries) != 0 {
		t.Fatalf("unexpected empty history: %+v", empty)
	}
	for n := 0; n < 3; n++ {
		command := CityPolicyChange{CityID: "sanaa", OperationID: fmt.Sprintf("city-audit-command-%d", n), ExpectedVersion: int64(n), MaxPauseSeconds: 100 + n, MaxPreparationMinutes: 20 + n, Reason: fmt.Sprintf("Reviewed change number %d", n)}
		if _, replay, e := source.ApplyCityPolicy(ctx, "operator-a", command); e != nil || replay {
			t.Fatalf("write: replay=%v %v", replay, e)
		}
		if _, replay, e := source.ApplyCityPolicy(ctx, "operator-a", command); e != nil || !replay {
			t.Fatalf("replay: %v %v", replay, e)
		}
	}
	p := read(cityAuditURL + "?limit=2")
	if p.CityID != "sanaa" || len(p.Entries) != 2 || p.Entries[0].Version != 3 || p.Entries[1].Version != 2 || p.NextBeforeVersion != "2" || p.Entries[0].MaxPauseSeconds != 102 || p.Entries[0].ChangedByActor != "operator-a" {
		t.Fatalf("wrong audit %+v", p)
	}
	p = read(cityAuditURL + "?limit=2&beforeVersion=2")
	if len(p.Entries) != 1 || p.Entries[0].Version != 1 || p.NextBeforeVersion != "" {
		t.Fatalf("wrong next page %+v", p)
	}
	if len(read(strings.Replace(cityAuditURL, "sanaa", "aden", 1)).Entries) != 0 {
		t.Fatal("cross-city audit leak")
	}
	if _, err = db.ExecContext(ctx, "UPDATE "+schema+".service_cities SET active=false WHERE id='sanaa'"); err != nil {
		t.Fatal(err)
	}
	if len(read(cityAuditURL).Entries) != 3 {
		t.Fatal("inactive city lost history")
	}
	if _, err = source.ReadCityPolicy(ctx, "sanaa"); err == nil {
		t.Fatal("history reactivated current policy")
	}
	identity.calls = 0
	identity.revokeAfterFirst = true
	w := cityAuditRequest(h, "GET", cityAuditURL, "token")
	if w.Code != 403 || strings.Contains(w.Body.String(), "entries") {
		t.Fatal("revoked read returned audit")
	}
	var count int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".store_operational_limits_audit WHERE city_id='sanaa'").Scan(&count); err != nil || count != 3 {
		t.Fatal("audit changed or duplicate replay")
	}
}

func TestCityPolicyHistoryRejectsReadContent(t *testing.T) {
	for _, tc := range []struct {
		name, target, body string
		chunked            bool
	}{
		{"bare query", cityAuditURL + "?", "", false},
		{"empty selector", cityAuditURL + "?limit=2&", "", false},
		{"content", cityAuditURL, "{}", false},
		{"transfer encoding", cityAuditURL, "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := &cityPolicyAuditFixture{}
			identity := &cityPolicyAuditIdentity{policyTestIdentity: policyTestIdentity{actor: identityaccess.VerifiedActor{Subject: "operator-a", Role: identityaccess.OperatorRole}}}
			h, err := MountCityPolicyRoutes(http.NewServeMux(), identity, fixture)
			if err != nil {
				t.Fatal(err)
			}
			req := httptest.NewRequest(http.MethodGet, tc.target, strings.NewReader(tc.body))
			if tc.chunked {
				req.TransferEncoding = []string{"chunked"}
				req.ContentLength = -1
			}
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("token"))
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusBadRequest || fixture.calls != 0 || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("invalid history request status=%d reads=%d: %s", rec.Code, fixture.calls, rec.Body.String())
			}
		})
	}
}
