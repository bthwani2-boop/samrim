package catalog

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/browseraccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/testfixture"
)

// Keep the test verifier independent of the HTTP route selection. A grant
// issued for one operation cannot authorize any of the other five operations.
type catalogBrowserIdentity struct {
	expected    string
	role        identityaccess.ActorRole
	allowed     bool
	calls       int
	nativeCalls int
	revokeAfter int
}

func (i *catalogBrowserIdentity) ResolveCurrentSession(context.Context, string) (identityaccess.VerifiedActor, error) {
	i.nativeCalls++
	return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
}
func (i *catalogBrowserIdentity) RequireOperatorPermission(context.Context, string, string, string) error {
	i.nativeCalls++
	return identityaccess.ErrForbidden
}
func (i *catalogBrowserIdentity) ResolveBrowserOwnerGrant(_ context.Context, token, operation string) (identityaccess.VerifiedActor, error) {
	i.calls++
	if operation != i.expected || token != base64.RawURLEncoding.EncodeToString(make([]byte, 68)) {
		return identityaccess.VerifiedActor{}, identityaccess.ErrUnauthorized
	}
	if !i.allowed || (i.revokeAfter > 0 && i.calls >= i.revokeAfter) {
		return identityaccess.VerifiedActor{}, identityaccess.ErrForbidden
	}
	return identityaccess.VerifiedActor{Subject: "operator-catalog", Role: i.role}, nil
}
func catalogBrowserMux(identity identityaccess.Sessions, grants *Catalog) http.Handler {
	mux := http.NewServeMux()
	v := NewOperatorCatalogVerticalsHandler(catalogForIdentity(grants, identity))
	mux.Handle("GET /v1/operators/verticals", v)
	mux.Handle("PUT /v1/operators/verticals/{verticalID}", v)
	c := NewOperatorCatalogCategoriesHandler(catalogForIdentity(grants, identity))
	mux.Handle("GET /v1/operators/verticals/{verticalID}/categories", c)
	mux.Handle("PUT /v1/operators/verticals/{verticalID}/categories/{categoryID}", c)
	s := NewOperatorSharedCatalogHandler(catalogForIdentity(grants, identity))
	mux.Handle("GET /v1/operators/verticals/{verticalID}/shared-products", s)
	mux.Handle("POST /v1/operators/verticals/{verticalID}/shared-products", s)
	return browseraccess.PrivateMux(mux, map[string]bool{"http://localhost:13000": true}, http.NotFoundHandler())
}
func TestOperatorCatalogDirectGrantRoutes(t *testing.T) {
	const root = "/v1/operators/verticals"
	operations := []struct{ method, path, body, operation string }{
		{"GET", root, "", "listOperatorCatalogVerticals"},
		{"PUT", root + "/food", verticalCommand("catalog-vertical", 0, true), "changeOperatorCatalogVertical"},
		{"GET", root + "/food/categories", "", "listOperatorCatalogCategories"},
		{"PUT", root + "/food/categories/root", categoryBody("catalog-category", 0, "null", true), "changeOperatorCatalogCategory"},
		{"GET", root + "/food/shared-products", "", "listOperatorSharedCatalogProducts"},
		{"POST", root + "/food/shared-products", `{"operationId":"catalog-shared","name":"Product","reason":"review"}`, "createOperatorSharedCatalogDraft"},
	}
	grant := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	const origin = "http://localhost:13000"
	for _, operation := range operations {
		t.Run(operation.operation, func(t *testing.T) {
			identity := &catalogBrowserIdentity{expected: operation.operation, role: identityaccess.OperatorRole, allowed: true}
			handler := catalogBrowserMux(identity, nil)
			send := func(method, token, requestOrigin string, cookie bool) *httptest.ResponseRecorder {
				body := operation.body
				if method == "OPTIONS" {
					body = ""
				}
				r := httptest.NewRequest(method, operation.path, strings.NewReader(body))
				r.Header.Set("Origin", requestOrigin)
				if method == "OPTIONS" {
					r.Header.Set("Access-Control-Request-Method", operation.method)
					r.Header.Set("Access-Control-Request-Headers", "authorization")
				} else {
					r.Header.Set("Authorization", "Bearer "+token)
					if body != "" {
						r.Header.Set("Content-Type", "application/json")
					}
					if cookie {
						r.Header.Set("Cookie", "synthetic=1")
					}
				}
				w := httptest.NewRecorder()
				handler.ServeHTTP(w, r)
				return w
			}
			if w := send("OPTIONS", "", origin, false); w.Code != 204 || w.Header().Get("Access-Control-Allow-Origin") != origin {
				t.Fatal("exact preflight", w.Code)
			}
			// With no database, successful authorization reaches only the
			// owner-unavailable decision; it may not fabricate a result.
			if w := send(operation.method, grant, origin, false); w.Code != 503 || identity.calls == 0 || identity.nativeCalls != 0 {
				t.Fatalf("grant did not reach canonical owner: %d %s calls=%d native=%d", w.Code, w.Body.String(), identity.calls, identity.nativeCalls)
			}
			identity.allowed = false
			if w := send(operation.method, grant, origin, false); w.Code != 403 {
				t.Fatal("revoked", w.Code)
			}
			identity.allowed = true
			identity.role = identityaccess.MerchantRole
			if w := send(operation.method, grant, origin, false); w.Code != 403 {
				t.Fatal("foreign role", w.Code)
			}
			identity.role = identityaccess.OperatorRole
			for _, alternate := range operations {
				if alternate.operation == operation.operation {
					continue
				}
				identity.expected = alternate.operation
				if w := send(operation.method, grant, origin, false); w.Code != 401 {
					t.Fatal("cross-operation", alternate.operation, w.Code)
				}
			}
			calls := identity.calls
			if w := send(operation.method, testfixture.Bearer("native"), origin, false); w.Code != 403 {
				t.Fatal("native bearer from browser", w.Code)
			}
			if w := send(operation.method, grant, "http://foreign.localhost:13000", false); w.Code != 403 {
				t.Fatal("foreign origin", w.Code)
			}
			if w := send(operation.method, grant, origin, true); w.Code != 403 {
				t.Fatal("cookie", w.Code)
			}
			if identity.calls != calls || identity.nativeCalls != 0 {
				t.Fatal("rejected request reached Identity")
			}
		})
	}
}

// The existing disposable taxonomy fixture runs the real DSH transaction for
// each direct grant. The verifier below controls authority transitions only;
// all mutations, immutable receipts and readbacks use PostgreSQL.
func verifyCatalogBrowserPostgres(t *testing.T, ctx context.Context, db *sql.DB, schema string, grants *Catalog) {
	t.Helper()
	identity := &catalogBrowserIdentity{role: identityaccess.OperatorRole, allowed: true}
	handler := catalogBrowserMux(identity, grants)
	const origin = "http://localhost:13000"
	const vertical = "browser-grant-vertical"
	const category = "browser-grant-category"
	root := "/v1/operators/verticals"
	item := root + "/" + vertical
	grant := base64.RawURLEncoding.EncodeToString(make([]byte, 68))
	send := func(method, path, operation, body string, revokeAfter, want int) []byte {
		t.Helper()
		identity.expected = operation
		identity.calls = 0
		identity.revokeAfter = revokeAfter
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.Header.Set("Origin", origin)
		r.Header.Set("Authorization", "Bearer "+grant)
		if body != "" {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != want || w.Header().Get("Cache-Control") != "no-store" || identity.nativeCalls != 0 {
			t.Fatalf("%s %s grant=%s code=%d want=%d calls=%d native=%d body=%s", method, path, operation, w.Code, want, identity.calls, identity.nativeCalls, w.Body.String())
		}
		return w.Body.Bytes()
	}
	count := func(table, operation string, want int) {
		t.Helper()
		var actual int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM "+schema+"."+table+" WHERE actor_id=$1 AND operation_id=$2", "operator-catalog", operation).Scan(&actual); err != nil || actual != want {
			t.Fatalf("durable %s count=%d want=%d err=%v", table, actual, want, err)
		}
	}
	command := func(method, path, operation, body, table, id string) []byte {
		t.Helper()
		send(method, path, operation, body, 2, 403)
		count(table, id, 0)
		uncertain := send(method, path, operation, body, 3, 503)
		if !strings.Contains(string(uncertain), "OPERATION_RESULT_UNKNOWN") {
			t.Fatal("postcommit effect misreported")
		}
		count(table, id, 1)
		replay := send(method, path, operation, body, 0, 200)
		count(table, id, 1)
		var result struct {
			ActorID     string
			OperationID string
			Replay      bool
		}
		if json.Unmarshal(replay, &result) != nil || result.ActorID != "operator-catalog" || result.OperationID != id || !result.Replay {
			t.Fatalf("wrong recovered receipt %s", replay)
		}
		send(method, path, operation, body, 1, 403)
		count(table, id, 1)
		return replay
	}
	var vr catalogVerticalReceipt
	if json.Unmarshal(command("PUT", item, "changeOperatorCatalogVertical", verticalCommand("browser-vertical-create", 0, true), "catalog_vertical_commands", "browser-vertical-create"), &vr) != nil ||
		vr.Vertical != (catalogVertical{ID: vertical, Active: true, Version: 1}) {
		t.Fatal("vertical receipt mismatch", vr)
	}
	var vp catalogVerticalPage
	if json.Unmarshal(send("GET", root+"?after=browser-grant", "listOperatorCatalogVerticals", "", 0, 200), &vp) != nil || vp.ActorID != "operator-catalog" {
		t.Fatal("vertical readback mismatch", vp)
	}
	found := false
	for _, v := range vp.Items {
		found = found || v == vr.Vertical
	}
	if !found {
		t.Fatal("committed vertical missing")
	}
	send("GET", root, "listOperatorCatalogVerticals", "", 2, 403)

	categoryPath := item + "/categories"
	var cr catalogCategoryReceipt
	if json.Unmarshal(command("PUT", categoryPath+"/"+category, "changeOperatorCatalogCategory", categoryBody("browser-category-create", 0, "null", true), "catalog_category_commands", "browser-category-create"), &cr) != nil ||
		cr.Category.ID != category || cr.Category.VerticalID != vertical || cr.Category.Version != 1 || !cr.Category.Active {
		t.Fatal("category receipt mismatch", cr)
	}
	var cp catalogCategoryPage
	if json.Unmarshal(send("GET", categoryPath, "listOperatorCatalogCategories", "", 0, 200), &cp) != nil || cp.ActorID != "operator-catalog" || cp.VerticalID != vertical || len(cp.Items) != 1 || cp.Items[0] != cr.Category {
		t.Fatal("category readback mismatch", cp)
	}
	send("GET", categoryPath, "listOperatorCatalogCategories", "", 2, 403)

	sharedPath := item + "/shared-products"
	const draft = `{"operationId":"browser-shared-create","name":"Synthetic Shared Product","reason":"Isolated catalog proof"}`
	var sr sharedCatalogDraftReceipt
	if json.Unmarshal(command("POST", sharedPath, "createOperatorSharedCatalogDraft", draft, "catalog_shared_product_commands", "browser-shared-create"), &sr) != nil ||
		sr.VerticalID != vertical || sr.ProductID == "" || sr.VariantID == "" || sr.Name != "Synthetic Shared Product" {
		t.Fatal("shared Product receipt mismatch", sr)
	}
	var sp sharedCatalogProductPage
	if json.Unmarshal(send("GET", sharedPath, "listOperatorSharedCatalogProducts", "", 0, 200), &sp) != nil || sp.ActorID != "operator-catalog" || sp.VerticalID != vertical || len(sp.Items) != 1 ||
		sp.Items[0] != (sharedCatalogProduct{ID: sr.ProductID, Name: sr.Name, Active: false}) {
		t.Fatal("shared Product readback mismatch", sp)
	}
	send("GET", sharedPath, "listOperatorSharedCatalogProducts", "", 2, 403)
	var products, variants, offers int
	if err := db.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM "+schema+".products WHERE id=$1 AND shared_vertical_id=$2 AND scope='SHARED' AND NOT active),"+
		"(SELECT count(*) FROM "+schema+".variants WHERE id=$3 AND product_id=$1 AND NOT sellable AND NOT required_attributes_valid),"+
		"(SELECT count(*) FROM "+schema+".offers WHERE product_id=$1)", sr.ProductID, vertical, sr.VariantID).Scan(&products, &variants, &offers); err != nil || products != 1 || variants != 1 || offers != 0 {
		t.Fatalf("shared draft effect products=%d variants=%d offers=%d err=%v", products, variants, offers, err)
	}
	t.Log("OPERATOR_CATALOG_DIRECT_POSTGRES_PASS: exact grants on six routes, precommit revocation rollback, postcommit unknown, immutable replay, durable readback and revoked disclosure denial")
}

// Test-only isolated principal binding: never mutates the shared data fixture.
func catalogForIdentity(base *Catalog, identity identityaccess.Sessions) *Catalog {
	if base == nil {
		return &Catalog{identity: identity}
	}
	return &Catalog{identity: identity, db: base.db, schema: base.schema}
}
