package catalog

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
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

type categoryIdentity struct {
	role        identityaccess.ActorRole
	grant       bool
	revokeAfter int
	checks      int
}

func (i *categoryIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	return identityaccess.VerifiedActor{Subject: "operator-category", Role: i.role}, nil
}
func (i *categoryIdentity) RequireOperatorPermission(_ context.Context, _ string, _ string, permission string) error {
	i.checks++
	if permission != "catalog" || !i.grant || (i.revokeAfter > 0 && i.checks >= i.revokeAfter) {
		return identityaccess.ErrForbidden
	}
	return nil
}
func categoryMux(i identityaccess.Sessions, g *Catalog) http.Handler {
	m := http.NewServeMux()
	h := NewOperatorCatalogCategoriesHandler(catalogForIdentity(g, i))
	m.Handle("GET /v1/operators/verticals/{verticalID}/categories", h)
	m.Handle("PUT /v1/operators/verticals/{verticalID}/categories/{categoryID}", h)
	return m
}
func categoryRequest(h http.Handler, method, path, body string, auth bool) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "/v1/operators/verticals/"+path, strings.NewReader(body))
	if auth {
		r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("test"))
	}
	if body != "" {
		r.Header.Set("Content-Type", "application/json")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}
func categoryBody(op string, version int, parent string, active bool) string {
	return fmt.Sprintf(`{"operationId":%q,"expectedVersion":%d,"parentId":%s,"name":"Category","active":%t,"reason":"Catalog correction"}`, op, version, parent, active)
}
func TestOperatorCatalogCategoryAdmission(t *testing.T) {
	for _, tc := range []struct {
		method, path, body string
		auth, grant        bool
		role               identityaccess.ActorRole
		want               int
	}{
		{"GET", "food/categories", "", false, true, identityaccess.OperatorRole, 401},
		{"GET", "food/categories", "", true, false, identityaccess.OperatorRole, 403},
		{"GET", "food/categories", "", true, true, identityaccess.MerchantRole, 403},
		{"GET", "food/categories?after=x&after=y", "", true, true, identityaccess.OperatorRole, 400},
		{"GET", "food/categories?actorId=x", "", true, true, identityaccess.OperatorRole, 400},
		{"PUT", "food/categories/leaf", `{"operationId":"command-1","expectedVersion":0,"name":"x","reason":"x"}`, true, true, identityaccess.OperatorRole, 400},
		{"PUT", "food/categories/leaf", categoryBody("command-1", 0, `"leaf"`, true), true, true, identityaccess.OperatorRole, 400},
		{"PUT", "food/categories/leaf", strings.Replace(categoryBody("command-1", 0, "null", true), `"active":true`, `"active":true,"active":false`, 1), true, true, identityaccess.OperatorRole, 400},
		{"PUT", "food/categories/leaf", categoryBody("command-1", 0, "null", true), true, false, identityaccess.OperatorRole, 403},
	} {
		i := &categoryIdentity{role: tc.role, grant: tc.grant}
		w := categoryRequest(categoryMux(i, nil), tc.method, tc.path, tc.body, tc.auth)
		if w.Code != tc.want {
			t.Fatalf("%s %s: %d %s", tc.method, tc.path, w.Code, w.Body.String())
		}
	}
}

func TestOperatorCatalogVerticalAdmission(t *testing.T) {
	for _, tc := range []struct {
		method, query, body string
		auth, grant         bool
		role                identityaccess.ActorRole
		status              int
	}{
		{"GET", "", "", false, true, identityaccess.OperatorRole, 401},
		{"GET", "", "", true, false, identityaccess.OperatorRole, 403},
		{"GET", "", "", true, true, identityaccess.MerchantRole, 403},
		{"GET", "?after=a&after=b", "", true, true, identityaccess.OperatorRole, 400},
		{"GET", "?actorId=other", "", true, true, identityaccess.OperatorRole, 400},
		{"GET", "?after=.", "", true, true, identityaccess.OperatorRole, 400},
		{"GET", "?", "", true, true, identityaccess.OperatorRole, 400},
		{"GET", "", "body", true, true, identityaccess.OperatorRole, 400},
		{"PUT", "", "", true, true, identityaccess.OperatorRole, 405},
	} {
		i := &categoryIdentity{role: tc.role, grant: tc.grant}
		r := httptest.NewRequest(tc.method, "/v1/operators/verticals"+tc.query, strings.NewReader(tc.body))
		if tc.auth {
			r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("test"))
		}
		w := httptest.NewRecorder()
		NewOperatorCatalogVerticalsHandler(catalogForIdentity(nil, i)).ServeHTTP(w, r)
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%+v: %d %s", tc, w.Code, w.Body.String())
		}
	}
}

func TestOperatorCatalogCategoriesRealPostgres(t *testing.T) {
	db, ctx, schema, _ := testfixture.MerchantFixture(t, "taxonomy", 45*time.Second)
	if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".verticals(id,active) VALUES('food',true),('retail',true)"); err != nil {
		t.Fatal(err)
	}
	grants := &Catalog{db: db, schema: schema}
	i := &categoryIdentity{role: identityaccess.OperatorRole, grant: true}
	h := categoryMux(i, grants)
	for n := 0; n < 19; n++ {
		if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".verticals(id,active) VALUES($1,$2)", fmt.Sprintf("unpublished-%02d", n), n != 18); err != nil {
			t.Fatal(err)
		}
	}
	verticalHandler := NewOperatorCatalogVerticalsHandler(catalogForIdentity(grants, i))
	readVerticals := func(query string, status int) catalogVerticalPage {
		t.Helper()
		r := httptest.NewRequest("GET", "/v1/operators/verticals"+query, nil)
		r.Header.Set("Authorization", "Bearer "+testfixture.Bearer("test"))
		w := httptest.NewRecorder()
		verticalHandler.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("%d want %d: %s", w.Code, status, w.Body.String())
		}
		var p catalogVerticalPage
		if status == 200 && json.Unmarshal(w.Body.Bytes(), &p) != nil {
			t.Fatal(w.Body.String())
		}
		return p
	}
	verticals := readVerticals("", 200)
	if len(verticals.Items) != 20 || verticals.Items[0].ID != "food" || verticals.NextCursor != "unpublished-17" || verticals.ActorID != "operator-category" {
		t.Fatal(verticals)
	}
	verticals = readVerticals("?after="+verticals.NextCursor, 200)
	if len(verticals.Items) != 1 || verticals.Items[0].ID != "unpublished-18" || verticals.Items[0].Active || verticals.NextCursor != "" {
		t.Fatal(verticals)
	}
	if len(readVerticals("?after=unpublished-18", 200).Items) != 0 {
		t.Fatal("expected empty tail")
	}
	i.checks = 0
	i.revokeAfter = 2
	readVerticals("", 403)
	i.revokeAfter = 0
	t.Run("SharedProductCursorIsScopedToVertical", func(t *testing.T) {
		for n := 0; n <= categoryPageLimit; n++ {
			if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".products(id,shared_vertical_id,name,active) VALUES($1,'food',$2,$3)",
				fmt.Sprintf("page-%02d", n), "Synthetic Product", n < categoryPageLimit); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".products(id,shared_vertical_id,name) VALUES('page-foreign','retail','Other vertical')"); err != nil {
			t.Fatal(err)
		}
		handler := NewOperatorSharedCatalogHandler(catalogForIdentity(grants, i))
		page := func(query string, status int) sharedCatalogProductPage {
			t.Helper()
			req := httptest.NewRequest("GET", "/v1/operators/verticals/food/shared-products"+query, nil)
			req.SetPathValue("verticalID", "food")
			req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("test"))
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, req)
			if res.Code != status {
				t.Fatalf("shared products: HTTP %d, expected %d: %s", res.Code, status, res.Body.String())
			}
			var out sharedCatalogProductPage
			if status == 200 && json.Unmarshal(res.Body.Bytes(), &out) != nil {
				t.Fatal("invalid shared product page")
			}
			return out
		}
		first := page("", 200)
		if first.ActorID != "operator-category" || first.VerticalID != "food" || len(first.Items) != categoryPageLimit ||
			first.Items[0].ID != "page-00" || first.NextCursor != fmt.Sprintf("page-%02d", categoryPageLimit-1) {
			t.Fatalf("wrong first shared product page: %+v", first)
		}
		tail := page("?after="+first.NextCursor, 200)
		if len(tail.Items) != 1 || tail.Items[0].ID != fmt.Sprintf("page-%02d", categoryPageLimit) ||
			tail.Items[0].Active || tail.NextCursor != "" {
			t.Fatalf("wrong second page or draft admission: %+v", tail)
		}
		if rest := page("?after="+tail.Items[0].ID, 200); len(rest.Items) != 0 || rest.NextCursor != "" {
			t.Fatalf("foreign product escaped vertical scope: %+v", rest)
		}
		page("?cursor="+first.NextCursor, 400)
	})
	put := func(path, body string, status int) catalogCategoryReceipt {
		t.Helper()
		w := categoryRequest(h, "PUT", path, body, true)
		if w.Code != status {
			t.Fatalf("%s: %d want %d: %s", path, w.Code, status, w.Body.String())
		}
		var r catalogCategoryReceipt
		if status == 200 {
			if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
				t.Fatal(err)
			}
		}
		return r
	}
	root := categoryBody("command-root", 0, "null", true)
	first := put("food/categories/root", root, 200)
	if first.Replay || first.Category.Version != 1 || first.Category.ID != "root" {
		t.Fatal(first)
	}
	put("retail/categories/foreign", categoryBody("command-foreign", 0, `"root"`, true), 409)
	put("food/categories/child", categoryBody("command-child", 0, `"root"`, true), 200)
	put("food/categories/leaf", categoryBody("command-leaf", 0, `"child"`, true), 200)
	put("food/categories/root", categoryBody("command-disable", 1, "null", false), 409)
	put("food/categories/root", categoryBody("command-cycle", 1, `"leaf"`, true), 409)
	put("food/categories/root", categoryBody("command-root", 1, "null", true), 409)
	put("food/categories/root", categoryBody("command-stale", 0, "null", true), 409)
	put("food/categories/root", categoryBody("command-update", 1, "null", true), 200)
	replay := put("food/categories/root", root, 200)
	if !replay.Replay || replay.Category.Version != 1 {
		t.Fatal(replay)
	}
	for n := 0; n < 20; n++ {
		put(fmt.Sprintf("food/categories/item-%02d", n), categoryBody(fmt.Sprintf("command-item-%02d", n), 0, "null", true), 200)
	}
	read := func(path string) catalogCategoryPage {
		t.Helper()
		w := categoryRequest(h, "GET", path, "", true)
		var page catalogCategoryPage
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &page) != nil {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
		return page
	}
	p := read("food/categories")
	if len(p.Items) != 20 || p.NextCursor != p.Items[19].ID || p.ActorID != "operator-category" {
		t.Fatal(p)
	}
	p = read("food/categories?after=" + p.NextCursor)
	if len(p.Items) != 3 || p.NextCursor != "" {
		t.Fatal(p)
	}
	if len(read("retail/categories").Items) != 0 {
		t.Fatal("cross vertical")
	}
	i.checks = 0
	i.revokeAfter = 2
	put("food/categories/denied", categoryBody("command-denied", 0, "null", true), 403)
	i.revokeAfter = 0
	var count int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_categories WHERE id='denied'").Scan(&count); err != nil || count != 0 {
		t.Fatalf("revocation did not roll back: %d %v", count, err)
	}
	// A durable commit can outlive permission. Never deliver its receipt to a
	// now-revoked principal; recover the exact same operation after authority returns.
	i.checks = 0
	i.revokeAfter = 3
	uncertain := categoryBody("command-uncertain", 0, "null", true)
	w := categoryRequest(h, "PUT", "food/categories/uncertain", uncertain, true)
	if w.Code != 503 || !strings.Contains(w.Body.String(), "OPERATION_RESULT_UNKNOWN") {
		t.Errorf("postcommit revocation: %d %s", w.Code, w.Body.String())
	}
	i.revokeAfter = 0
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+".catalog_category_commands WHERE operation_id='command-uncertain'").Scan(&count); err != nil || count != 1 {
		t.Fatalf("committed operation lost: %d %v", count, err)
	}
	if result := put("food/categories/uncertain", uncertain, 200); !result.Replay || result.Category.Version != 1 {
		t.Fatal(result)
	}
	// Current authority is also required to disclose private rejection facts.
	i.checks = 0
	i.revokeAfter = 2
	w = categoryRequest(h, "PUT", "absent/categories/missing", categoryBody("command-missing", 0, "null", true), true)
	if w.Code != 403 {
		t.Errorf("revoked decision disclosure: %d %s", w.Code, w.Body.String())
	}
	i.revokeAfter = 0
	if _, err := db.ExecContext(ctx, "DELETE FROM "+schema+".catalog_category_commands WHERE category_id='root'"); err == nil {
		t.Fatal("mutable command evidence")
	}
	if _, err := db.ExecContext(ctx, "UPDATE "+schema+".catalog_categories SET parent_id='leaf',version=version+1 WHERE id='root'"); err == nil {
		t.Fatal("mutable tree edge")
	}
	t.Run("DirectBrowserGrantDurability", func(t *testing.T) {
		verifyCatalogBrowserPostgres(t, ctx, db, schema, grants)
	})
}
