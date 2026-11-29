package discovery

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/dbscope"
)

func TestCityDirectoryRejectsOutOfContractQueriesBeforeOwnerRead(t *testing.T) {
	for _, query := range []string{"limit=51", "limit=01", "limit=%2B1", "cursor=first&cursor=second", "cursor=", "cursor=%0A", "cursor=" + strings.Repeat("a", 513), "city_id=aden", "%GG=1"} {
		t.Run(query, func(t *testing.T) {
			w := httptest.NewRecorder()
			(&Server{}).ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/v1/public/cities?"+query, nil))
			if w.Code != 400 {
				t.Fatalf("invalid query %q returned %d", query, w.Code)
			}
		})
	}
}

func TestOwnerBackedActiveCityDirectory(t *testing.T) {
	owner, server := seededDiscoveryFixture(t)
	const route = "/v1/public/cities"
	var first, second page[string]
	readDiscoveryJSON(t, server, route+"?limit=1", 200, &first)
	if len(first.Items) != 1 || first.Items[0] != "aden" || first.NextCursor == "" {
		t.Fatalf("bad first city page: %+v", first)
	}
	continuation := "?limit=1&cursor=" + url.QueryEscape(first.NextCursor)
	readDiscoveryJSON(t, server, route+continuation, 200, &second)
	if len(second.Items) != 1 || second.Items[0] != "sanaa" || second.NextCursor != "" || second.Revision != first.Revision {
		t.Fatalf("bad second city page: %+v", second)
	}
	var failure map[string]string
	readDiscoveryJSON(t, server, "/v1/public/verticals"+continuation+"&city_id=aden", 400, &failure)
	if failure["error"] != "INVALID_CURSOR" {
		t.Fatalf("cross directory cursor: %v", failure)
	}
	tx, err := dbscope.Begin(t.Context(), owner.DB, owner.Schema, nil, "service_cities", "public_revision")
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(t.Context(), "UPDATE service_cities SET active=false WHERE id='sanaa'"); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.ExecContext(t.Context(), "UPDATE public_revision SET revision=revision+1 WHERE singleton"); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(); err != nil {
		t.Fatal(err)
	}
	failure = nil
	readDiscoveryJSON(t, server, route+continuation, 409, &failure)
	if failure["error"] != "STALE_CURSOR" {
		t.Fatalf("old cursor survived owner revision: %v", failure)
	}
	var current page[string]
	readDiscoveryJSON(t, server, route, 200, &current)
	if len(current.Items) != 1 || current.Items[0] != "aden" || current.NextCursor != "" || current.Revision <= first.Revision {
		t.Fatalf("inactive city exposed: %+v", current)
	}
}
