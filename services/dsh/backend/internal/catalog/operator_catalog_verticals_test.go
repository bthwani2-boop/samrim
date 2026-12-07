package catalog

import (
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

func verticalCommand(op string, version int64, active bool) string {
	return fmt.Sprintf(`{"operationId":%q,"expectedVersion":%d,"active":%t,"reason":"Registry review"}`, op, version, active)
}

func verticalMux(i identityaccess.Sessions, g *Catalog) http.Handler {
	m := http.NewServeMux()
	h := NewOperatorCatalogVerticalsHandler(catalogForIdentity(g, i))
	m.Handle("GET /v1/operators/verticals", h)
	m.Handle("PUT /v1/operators/verticals/{verticalID}", h)
	return m
}

func TestOperatorVerticalCommandAdmission(t *testing.T) {
	body := verticalCommand("vertical-create", 0, true)
	for _, tc := range []struct {
		path, body  string
		auth, grant bool
		role        identityaccess.ActorRole
		want        int
	}{
		{"food", body, false, true, identityaccess.OperatorRole, 401},
		{"food", body, true, false, identityaccess.OperatorRole, 403},
		{"food", body, true, true, identityaccess.MerchantRole, 403},
		{"food?", body, true, true, identityaccess.OperatorRole, 400},
		{"food?after=a", body, true, true, identityaccess.OperatorRole, 400},
		{"food", strings.Replace(body, `"active":true`, `"active":true,"active":false`, 1), true, true, identityaccess.OperatorRole, 400},
		{"food", strings.Replace(body, `"expectedVersion":0`, `"expectedVersion":9007199254740991`, 1), true, true, identityaccess.OperatorRole, 400},
		{"food", body, true, true, identityaccess.OperatorRole, 503},
	} {
		i := &categoryIdentity{role: tc.role, grant: tc.grant}
		w := categoryRequest(verticalMux(i, nil), "PUT", tc.path, tc.body, tc.auth)
		if w.Code != tc.want || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%+v: %d %s", tc, w.Code, w.Body.String())
		}
	}
}

func TestOperatorVerticalLifecycleRealPostgres(t *testing.T) {
	db, ctx, schema, _ := testfixture.MerchantFixture(t, "vertical", 45*time.Second)
	g := &Catalog{db: db, schema: schema}
	i := &categoryIdentity{role: identityaccess.OperatorRole, grant: true}
	h := verticalMux(i, g)
	type receipt struct {
		ActorID     string
		OperationID string
		Vertical    struct {
			ID      string
			Active  bool
			Version int64
		}
		Replay bool
	}
	put := func(id, body string, status int) receipt {
		t.Helper()
		w := categoryRequest(h, "PUT", id, body, true)
		if w.Code != status {
			t.Fatalf("%s: %d want %d: %s", id, w.Code, status, w.Body.String())
		}
		var r receipt
		if status == 200 && json.Unmarshal(w.Body.Bytes(), &r) != nil {
			t.Fatal(w.Body.String())
		}
		return r
	}
	create := verticalCommand("vertical-create", 0, true)
	first := put("food", create, 200)
	if first.ActorID != "operator-category" || first.OperationID != "vertical-create" || first.Vertical.ID != "food" || !first.Vertical.Active || first.Vertical.Version != 1 || first.Replay {
		t.Fatal(first)
	}
	// Synthetic fixtures retain their own Store/category facts across deactivation.
	if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".service_cities(id,active) VALUES('sanaa',true)"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, "INSERT INTO "+schema+".stores(id,owner_actor_id,city_id,vertical_id,relation,name,published) VALUES('shop','merchant-a','sanaa','food','MARKETPLACE','Synthetic Shop',true)"); err != nil {
		t.Fatal(err)
	}
	cw := categoryRequest(categoryMux(i, g), "PUT", "food/categories/root", categoryBody("vertical-category", 0, "null", true), true)
	if cw.Code != 200 {
		t.Fatal(cw.Code, cw.Body.String())
	}
	put("retail", create, 409)
	put("food", verticalCommand("vertical-stale", 0, false), 409)
	second := put("food", verticalCommand("vertical-disable", 1, false), 200)
	if second.Vertical.Active || second.Vertical.Version != 2 || second.Replay {
		t.Fatal(second)
	}
	var retained int
	if err := db.QueryRowContext(ctx, "SELECT (SELECT count(*) FROM "+schema+".stores WHERE vertical_id='food' AND published)+(SELECT count(*) FROM "+schema+".catalog_categories WHERE vertical_id='food' AND active)").Scan(&retained); err != nil || retained != 2 {
		t.Fatalf("deactivation erased dependent facts: %d %v", retained, err)
	}
	replay := put("food", create, 200)
	if !replay.Replay || replay.Vertical.Version != 1 || !replay.Vertical.Active {
		t.Fatal(replay)
	}
	i.checks = 0
	i.revokeAfter = 2
	put("food", verticalCommand("vertical-revoked", 2, true), 403)
	i.revokeAfter = 0
	i.checks = 0
	i.revokeAfter = 3
	uncertain := verticalCommand("vertical-uncertain", 2, true)
	put("food", uncertain, 503)
	i.revokeAfter = 0
	recovered := put("food", uncertain, 200)
	if !recovered.Replay || !recovered.Vertical.Active || recovered.Vertical.Version != 3 {
		t.Fatal(recovered)
	}
	var revision, version, count int64
	var active bool
	if err := db.QueryRowContext(ctx, "SELECT revision,(SELECT version FROM "+schema+".verticals WHERE id='food'),(SELECT active FROM "+schema+".verticals WHERE id='food'),(SELECT count(*) FROM "+schema+".catalog_vertical_commands) FROM "+schema+".public_revision WHERE singleton").Scan(&revision, &version, &active, &count); err != nil || revision != 3 || version != 3 || !active || count != 3 {
		t.Fatalf("durable registry: %d %d %t %d %v", revision, version, active, count, err)
	}
	// Independent HTTP requests race on the same version and operation ID.
	race := func(a, b string) []*httptest.ResponseRecorder {
		out := make(chan *httptest.ResponseRecorder, 2)
		start := make(chan struct{})
		for _, body := range []string{a, b} {
			go func(body string) {
				<-start
				out <- categoryRequest(verticalMux(&categoryIdentity{role: identityaccess.OperatorRole, grant: true}, g), "PUT", "food", body, true)
			}(body)
		}
		close(start)
		return []*httptest.ResponseRecorder{<-out, <-out}
	}
	firstRace := race(verticalCommand("vertical-race-a", 3, false), verticalCommand("vertical-race-b", 3, false))
	if !((firstRace[0].Code == 200 && firstRace[1].Code == 409) || (firstRace[1].Code == 200 && firstRace[0].Code == 409)) {
		t.Fatalf("version race: %d %d", firstRace[0].Code, firstRace[1].Code)
	}
	same := verticalCommand("vertical-replay-race", 4, true)
	secondRace := race(same, same)
	replays := 0
	for _, w := range secondRace {
		var r receipt
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &r) != nil || r.Vertical.Version != 5 {
			t.Fatal(w.Code, w.Body.String())
		}
		if r.Replay {
			replays++
		}
	}
	if replays != 1 {
		t.Fatal("same operation did not replay exactly once", replays)
	}
	if err := db.QueryRowContext(ctx, "SELECT revision,(SELECT count(*) FROM "+schema+".catalog_vertical_commands) FROM "+schema+".public_revision WHERE singleton").Scan(&revision, &count); err != nil || revision != 5 || count != 5 {
		t.Fatalf("concurrent effects: %d %d %v", revision, count, err)
	}
	if _, err := db.ExecContext(ctx, "DELETE FROM "+schema+".catalog_vertical_commands"); err == nil {
		t.Fatal("mutable history")
	}
	if _, err := db.ExecContext(ctx, "UPDATE "+schema+".public_revision SET revision=9007199254740991 WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	put("food", verticalCommand("vertical-exhausted", 5, false), 503)
	if err := db.QueryRowContext(ctx, "SELECT active,version FROM "+schema+".verticals WHERE id='food'").Scan(&active, &version); err != nil || !active || version != 5 {
		t.Fatalf("exhausted revision changed registry: %t %d %v", active, version, err)
	}
	req := httptest.NewRequest("GET", "/v1/operators/verticals?after=aaa", nil)
	req.Header.Set("Authorization", "Bearer "+testfixture.Bearer("test"))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"version":5`) {
		t.Fatal(w.Code, w.Body.String())
	}
}
