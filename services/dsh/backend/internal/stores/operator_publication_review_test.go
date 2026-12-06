package stores

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type publicationAdmissionIdentity struct {
	t                         *testing.T
	role                      identityaccess.ActorRole
	sessionErr, permissionErr error
	sessions, permissions     int
	secondActor               string
	secondPermissionErr       error
	cancelAfterSecond         context.CancelFunc
}

func (i *publicationAdmissionIdentity) ResolveCurrentSession(_ context.Context, token string) (identityaccess.VerifiedActor, error) {
	i.sessions++
	if token != testfixture.Bearer("synthetic") {
		i.t.Errorf("unexpected credential passed to Identity")
	}
	if i.sessionErr != nil {
		return identityaccess.VerifiedActor{}, i.sessionErr
	}
	actor := "operator-a"
	if i.sessions > 1 && i.secondActor != "" {
		actor = i.secondActor
	}
	return identityaccess.VerifiedActor{Subject: actor, Role: i.role}, nil
}

func (i *publicationAdmissionIdentity) RequireOperatorPermission(_ context.Context, token, actor, permission string) error {
	i.permissions++
	expected := "operator-a"
	if i.sessions > 1 && i.secondActor != "" {
		expected = i.secondActor
	}
	if token != testfixture.Bearer("synthetic") || actor != expected || permission != "merchant" {
		i.t.Errorf("incorrect publication authorization boundary")
	}
	if i.permissions > 1 {
		if i.cancelAfterSecond != nil {
			i.cancelAfterSecond()
		}
		return i.secondPermissionErr
	}
	return i.permissionErr
}

const publicationTestPath = "/v1/operators/cities/sanaa/store-publication-review/DIRECT"

func publicationTestMux(identity identityaccess.Sessions, grants *PostgresRepository) *http.ServeMux {
	mux := http.NewServeMux()
	mux.Handle("/v1/operators/cities/{cityID}/store-publication-review/{relation}", NewOperatorPublicationReviewHandler(identity, grants))
	return mux
}

func TestOperatorPublicationReviewAdmission(t *testing.T) {
	const path = publicationTestPath
	for _, tc := range []struct {
		name, method, target, body, auth string
		role                             identityaccess.ActorRole
		sessionErr, permissionErr        error
		chunked, duplicateAuth           bool
		status, sessions, permissions    int
	}{
		{name: "anonymous", method: "GET", target: path, status: 401},
		{name: "duplicate bearer", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), duplicateAuth: true, status: 401},
		{name: "merchant", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.MerchantRole, status: 403, sessions: 1},
		{name: "revoked", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), sessionErr: identityaccess.ErrUnauthorized, status: 401, sessions: 1},
		{name: "identity unavailable", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), sessionErr: identityaccess.ErrIdentityUnavailable, status: 503, sessions: 1},
		{name: "other grant", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, permissionErr: identityaccess.ErrForbidden, status: 403, sessions: 1, permissions: 1},
		{name: "permission unavailable", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, permissionErr: identityaccess.ErrIdentityUnavailable, status: 503, sessions: 1, permissions: 1},
		{name: "empty query", method: "GET", target: path + "?", auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 400},
		{name: "empty segment", method: "GET", target: path + "?&", auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 400},
		{name: "extra segment", method: "GET", target: path + "?after=store-01&", auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 400},
		{name: "empty cursor", method: "GET", target: path + "?after=", auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400},
		{name: "repeated cursor", method: "GET", target: path + "?after=a&after=b", auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400},
		{name: "invalid cursor", method: "GET", target: path + "?after=../x", auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400},
		{name: "unscoped cursor", method: "GET", target: path + "?after=store-01", auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 400},
		{name: "foreign city cursor", method: "GET", target: path + "?after=aden.DIRECT.store-01", auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 400},
		{name: "foreign relation cursor", method: "GET", target: path + "?after=sanaa.MARKETPLACE.store-01", auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 400},
		{name: "injected actor", method: "GET", target: path + "?actorId=other", auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400},
		{name: "invalid relation", method: "GET", target: strings.Replace(path, "DIRECT", "OTHER", 1), auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400},
		{name: "invalid city", method: "GET", target: strings.Replace(path, "sanaa", "Sanaa", 1), auth: "Bearer " + testfixture.Bearer("synthetic"), status: 400},
		{name: "body", method: "GET", target: path, body: "{}", auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 400},
		{name: "chunked", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), chunked: true, role: identityaccess.OperatorRole, status: 400},
		{name: "HEAD", method: "HEAD", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), status: 405},
		{name: "PATCH", method: "PATCH", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), status: 405},
		{name: "first page unavailable", method: "GET", target: path, auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 503, sessions: 1, permissions: 1},
		{name: "next page unavailable", method: "GET", target: path + "?after=sanaa.DIRECT.store-01", auth: "Bearer " + testfixture.Bearer("synthetic"), role: identityaccess.OperatorRole, status: 503, sessions: 1, permissions: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			identity := &publicationAdmissionIdentity{t: t, role: tc.role, sessionErr: tc.sessionErr, permissionErr: tc.permissionErr}
			mux := publicationTestMux(identity, nil)
			req := httptest.NewRequest(tc.method, tc.target, strings.NewReader(tc.body))
			if tc.auth != "" {
				req.Header.Set("Authorization", tc.auth)
			}
			if tc.duplicateAuth {
				req.Header.Add("Authorization", tc.auth)
			}
			if tc.chunked {
				req.TransferEncoding = []string{"chunked"}
				req.ContentLength = -1
			}
			req.Header.Set("X-Actor-ID", "untrusted-actor")
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, req)
			if w.Code != tc.status || identity.sessions != tc.sessions || identity.permissions != tc.permissions || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("status=%d sessions=%d permissions=%d response=%s", w.Code, identity.sessions, identity.permissions, w.Body.String())
			}
			if tc.status == 405 && (w.Header().Get("Allow") != "GET" || w.Body.Len() != 0) {
				t.Fatal("incorrect method rejection")
			}
		})
	}
}

func TestOperatorPublicationReviewRealPostgres(t *testing.T) {
	db, ctx, schema, _ := testfixture.MerchantFixture(t, "publication", 45*time.Second)
	exec := func(statement string) {
		t.Helper()
		if _, err := db.ExecContext(ctx, strings.ReplaceAll(statement, "__SCHEMA__", schema)); err != nil {
			t.Fatal(err)
		}
	}
	exec("INSERT INTO __SCHEMA__.service_cities(id,active) VALUES('sanaa',true),('aden',true)")
	exec("INSERT INTO __SCHEMA__.verticals(id,active) VALUES('grocery',true)")
	exec("INSERT INTO __SCHEMA__.store_registration_terms(version,body) VALUES('review-terms-v1','Synthetic terms')")
	exec(`INSERT INTO __SCHEMA__.stores(id,owner_actor_id,city_id,vertical_id,relation,name,published,latitude,longitude)
		SELECT 'store-'||lpad(i::text,2,'0'),'merchant-a','sanaa','grocery','DIRECT','Store '||i,false,15.3,44.2 FROM generate_series(1,21) AS i`)
	exec(`INSERT INTO __SCHEMA__.stores(id,owner_actor_id,city_id,vertical_id,relation,name,published)
		VALUES('published','merchant-a','sanaa','grocery','DIRECT','Published',true),
		('other-relation','merchant-a','sanaa','grocery','MARKETPLACE','Market',false),
		('other-city','merchant-a','aden','grocery','DIRECT','Other',false)`)
	exec(`INSERT INTO __SCHEMA__.store_registration_commands(actor_id,operation_id,request_hash,store_id,policy_version,terms_version)
		VALUES('merchant-a','review-operation-001',repeat('a',64),'store-01',1,'review-terms-v1')`)
	grants, err := NewPostgresRepository(db, schema)
	if err != nil {
		t.Fatal(err)
	}

	request := func(identity *publicationAdmissionIdentity, target string, requestCtx context.Context) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, target, nil).WithContext(requestCtx)
		req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
		w := httptest.NewRecorder()
		publicationTestMux(identity, grants).ServeHTTP(w, req)
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("private page cacheable")
		}
		if identity.sessions != 2 || identity.permissions != 2 {
			t.Fatalf("missing before/after authorization: %d/%d", identity.sessions, identity.permissions)
		}
		return w
	}
	read := func(path string) PublicationReviewPage {
		t.Helper()
		w := request(&publicationAdmissionIdentity{t: t, role: identityaccess.OperatorRole}, path, ctx)
		if w.Code != 200 {
			t.Fatalf("status=%d: %s", w.Code, w.Body.String())
		}
		var page PublicationReviewPage
		if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		return page
	}
	first := read(publicationTestPath)
	if first.CityID != "sanaa" || first.Relation != "DIRECT" || len(first.Items) != 20 || first.NextCursor != "sanaa.DIRECT.store-20" {
		t.Fatalf("incorrect first page: %+v", first)
	}
	if !first.Items[0].RegistrationTermsRecorded || !first.Items[0].LocationRecorded || first.Items[0].WeeklyHoursRecorded || first.Items[0].CatalogRecorded || first.Items[1].RegistrationTermsRecorded {
		t.Fatalf("incorrect observed facts: %+v", first.Items[0])
	}
	next := read(publicationTestPath + "?after=" + first.NextCursor)
	if len(next.Items) != 1 || next.Items[0].ID != "store-21" || next.NextCursor != "" {
		t.Fatalf("incorrect continuation: %+v", next)
	}
	market := read(strings.Replace(publicationTestPath, "DIRECT", "MARKETPLACE", 1))
	if len(market.Items) != 1 || market.Items[0].ID != "other-relation" {
		t.Fatal("cross-relation read")
	}
	aden := read(strings.Replace(publicationTestPath, "sanaa", "aden", 1))
	if len(aden.Items) != 1 || aden.Items[0].ID != "other-city" {
		t.Fatal("cross-city read")
	}

	for _, tc := range []struct {
		name, actor string
		permission  error
		cancel      bool
		want        int
	}{
		{name: "revoked permission", permission: identityaccess.ErrForbidden, want: 403},
		{name: "changed actor", actor: "operator-b", want: 403},
		{name: "owner lost", permission: identityaccess.ErrIdentityUnavailable, want: 503},
		{name: "cancelled", cancel: true, want: 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requestCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			i := &publicationAdmissionIdentity{t: t, role: identityaccess.OperatorRole, secondActor: tc.actor, secondPermissionErr: tc.permission}
			if tc.cancel {
				i.cancelAfterSecond = cancel
			}
			w := request(i, publicationTestPath, requestCtx)
			if w.Code != tc.want || strings.Contains(w.Body.String(), "store-01") || strings.Contains(w.Body.String(), "items") {
				t.Fatalf("private page leaked after changed decision: %d %s", w.Code, w.Body.String())
			}
		})
	}

	// Exercise the same actual database snapshot through the scoped grant
	// boundary, including revocation after read and changed principal.
	for _, tc := range []struct {
		name, actor     string
		denyAfter, want int
	}{
		{"browser read", "", 0, 200},
		{"browser revoked after read", "", 2, 403},
		{"browser changed actor", "operator-b", 0, 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i := &publicationBrowserIdentity{publicationAdmissionIdentity: &publicationAdmissionIdentity{t: t, role: identityaccess.OperatorRole}, operation: publicationReviewOperation, denyAfter: tc.denyAfter, secondActor: tc.actor}
			w := publicationBrowserRequest(i, grants, ctx, publicationTestPath, "http://localhost:13000", strings.Repeat("A", 91), false)
			if w.Code != tc.want || i.calls != 2 || i.sessions != 0 || i.permissions != 0 {
				t.Fatalf("HTTP=%d calls=%d native=%d/%d", w.Code, i.calls, i.sessions, i.permissions)
			}
			if tc.want == 200 {
				var p PublicationReviewPage
				if json.Unmarshal(w.Body.Bytes(), &p) != nil || p.NextCursor != first.NextCursor || len(p.Items) != len(first.Items) || p.Items[0] != first.Items[0] {
					t.Fatal("direct projection differs from owner read")
				}
			} else if strings.Contains(w.Body.String(), "items") || strings.Contains(w.Body.String(), "store-01") {
				t.Fatal("revoked grant leaked private page")
			}
		})
	}
	var count int
	if err = db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".stores WHERE published").Scan(&count); err != nil || count != 1 {
		t.Fatalf("review changed publication: %d %v", count, err)
	}
}

type publicationBrowserIdentity struct {
	*publicationAdmissionIdentity
	operation   string
	calls       int
	denyAfter   int
	secondActor string
}

func (i *publicationBrowserIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if token != strings.Repeat("A", 91) || operation != i.operation {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	if i.denyAfter != 0 && i.calls >= i.denyAfter {
		return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
	}
	actor := "operator-a"
	if i.calls > 1 && i.secondActor != "" {
		actor = i.secondActor
	}
	return identityaccess.VerifiedActor{Subject: actor, Role: i.role}, nil
}

func publicationBrowserRequest(identity identityaccess.Sessions, grants *PostgresRepository, ctx context.Context, target, origin, token string, cookie bool) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	mux.Handle("GET /v1/operators/cities/{cityID}/store-publication-review/{relation}", NewOperatorPublicationReviewHandler(identity, grants))
	r := httptest.NewRequest("GET", target, nil).WithContext(ctx)
	if origin != "" {
		r.Header.Set("Origin", origin)
	}
	r.Header.Set("Authorization", "Bearer "+token)
	if cookie {
		r.Header.Set("Cookie", "synthetic=1")
	}
	w := httptest.NewRecorder()
	browseraccess.PrivateMux(mux, map[string]bool{"http://localhost:13000": true}, http.NotFoundHandler()).ServeHTTP(w, r)
	return w
}

func TestPublicationBrowserGrantAdmission(t *testing.T) {
	const origin = "http://localhost:13000"
	grant := strings.Repeat("A", 91)
	for _, tc := range []struct {
		name, source, token, operation, path string
		role                                 identityaccess.ActorRole
		cookie                               bool
		want, calls                          int
	}{
		{"exact", origin, grant, publicationReviewOperation, publicationTestPath, identityaccess.OperatorRole, false, 503, 1},
		{"wrong operation", origin, grant, "listOperatorCatalogVerticals", publicationTestPath, identityaccess.OperatorRole, false, 401, 1},
		{"wrong role", origin, grant, publicationReviewOperation, publicationTestPath, identityaccess.MerchantRole, false, 403, 1},
		{"foreign origin", "http://foreign.invalid", grant, publicationReviewOperation, publicationTestPath, identityaccess.OperatorRole, false, 403, 0},
		{"cookie", origin, grant, publicationReviewOperation, publicationTestPath, identityaccess.OperatorRole, true, 403, 0},
		{"native in browser", origin, testfixture.Bearer("synthetic"), publicationReviewOperation, publicationTestPath, identityaccess.OperatorRole, false, 403, 0},
		{"grant without origin", "", grant, publicationReviewOperation, publicationTestPath, identityaccess.OperatorRole, false, 401, 0},
		{"foreign cursor", origin, grant, publicationReviewOperation, publicationTestPath + "?after=aden.DIRECT.store-01", identityaccess.OperatorRole, false, 400, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			i := &publicationBrowserIdentity{publicationAdmissionIdentity: &publicationAdmissionIdentity{t: t, role: tc.role}, operation: tc.operation}
			w := publicationBrowserRequest(i, nil, t.Context(), tc.path, tc.source, tc.token, tc.cookie)
			if w.Code != tc.want || i.calls != tc.calls || i.sessions != 0 || i.permissions != 0 || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("HTTP=%d want=%d calls=%d native=%d/%d body=%s", w.Code, tc.want, i.calls, i.sessions, i.permissions, w.Body.String())
			}
		})
	}
}

func TestStoreEmptyRequestRepresentationAcrossOwners(t *testing.T) {
	identity := fakeIdentity{actor: identityaccess.VerifiedActor{Subject: "merchant-a", Role: identityaccess.MerchantRole}}
	profile := NewMerchantStoreProfileHandler(&Lifecycle{identity: identity})
	operator := &publicationAdmissionIdentity{t: t, role: identityaccess.OperatorRole}
	finance := http.NewServeMux()
	finance.Handle("GET /v1/operators/stores/{storeID}/financial-standing", NewOperatorFinancialStandingHandler(operator, nil))
	publication := publicationTestMux(operator, nil)
	for _, route := range []struct {
		path    string
		handler http.Handler
	}{
		{"/v1/stores/store-a/profile", profile}, {"/v1/operators/stores/store-a/financial-standing", finance}, {publicationTestPath, publication},
	} {
		for name, alter := range testfixture.InvalidEmptyRepresentations() {
			t.Run(route.path+"/"+name, func(t *testing.T) {
				r := httptest.NewRequest("GET", route.path, nil)
				r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("synthetic"))
				alter(r)
				w := httptest.NewRecorder()
				route.handler.ServeHTTP(w, r)
				if w.Code != 400 || w.Header().Get("Cache-Control") != "no-store" {
					t.Fatalf("representation admitted: %d %s", w.Code, w.Body)
				}
			})
		}
	}
	if operator.sessions != 0 || operator.permissions != 0 {
		t.Fatal("malformed representation reached Identity")
	}
}
