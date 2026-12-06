package discovery

import (
	"encoding/base64"
	"math"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
)

func resolveCursorForTest(raw, kind, scope string, revision int64) (string, error) {
	r := httptest.NewRequest("GET", "/v1/public/cities", nil)
	if raw != "" {
		r.URL.RawQuery = "cursor=" + url.QueryEscape(raw)
	}
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return "", err
	}
	cursor, err := readPublicCursor(values, kind, scope)
	if err != nil {
		return "", err
	}
	return cursor.after(revision)
}

func TestPublicCursorCanonicalAdmission(t *testing.T) {
	encode := func(doc string) string { return base64.RawURLEncoding.EncodeToString([]byte(doc)) }
	for _, kind := range []string{"cities", "verticals", "stores", "offers"} {
		t.Run(kind, func(t *testing.T) {
			c := pageCursor{Kind: kind, Scope: "sanaa", After: "store-a", Revision: jsonwire.MaxExactInteger}
			raw := makeCursor(c)
			if got, err := resolveCursorForTest(raw, kind, c.Scope, c.Revision); got != c.After || err != nil {
				t.Fatalf("canonical cursor rejected: %q %v", got, err)
			}
			if _, err := resolveCursorForTest(raw, kind, c.Scope, c.Revision-1); err != errStale {
				t.Fatalf("stale: %v", err)
			}
			if _, err := resolveCursorForTest(raw, kind, "other", c.Revision); err != errInvalid {
				t.Fatalf("scope: %v", err)
			}
		})
	}
	if got, err := resolveCursorForTest("", "stores", "sanaa", 4); got != "" || err != nil {
		t.Fatal(got, err)
	}
	for _, v := range []struct{ name, doc string }{
		{"duplicate", "{\"kind\":\"stores\",\"scope\":\"other\",\"scope\":\"sanaa\",\"after\":\"store-a\",\"revision\":4}"},
		{"unknown", "{\"kind\":\"stores\",\"scope\":\"sanaa\",\"after\":\"store-a\",\"revision\":4,\"extra\":true}"},
		{"case", "{\"Kind\":\"stores\",\"scope\":\"sanaa\",\"after\":\"store-a\",\"revision\":4}"},
		{"whitespace", " {\"kind\":\"stores\",\"scope\":\"sanaa\",\"after\":\"store-a\",\"revision\":4}"},
		{"reordered", "{\"scope\":\"sanaa\",\"kind\":\"stores\",\"after\":\"store-a\",\"revision\":4}"},
		{"missing", "{\"kind\":\"stores\",\"scope\":\"sanaa\",\"after\":\"store-a\"}"},
		{"invalid-id", "{\"kind\":\"stores\",\"scope\":\"sanaa\",\"after\":\"../store-a\",\"revision\":4}"},
		{"zero", "{\"kind\":\"stores\",\"scope\":\"sanaa\",\"after\":\"store-a\",\"revision\":0}"},
		{"unsafe", "{\"kind\":\"stores\",\"scope\":\"sanaa\",\"after\":\"store-a\",\"revision\":9007199254740992}"},
		{"overflow", "{\"kind\":\"stores\",\"scope\":\"sanaa\",\"after\":\"store-a\",\"revision\":9223372036854775808}"},
		{"null", "null"},
	} {
		t.Run(v.name, func(t *testing.T) {
			if got, err := resolveCursorForTest(encode(v.doc), "stores", "sanaa", 4); got != "" || err != errInvalid {
				t.Fatalf("admitted: %q %v", got, err)
			}
		})
	}
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
	found := false
	for _, after := range []string{"a", "ab", "abc"} {
		raw := makeCursor(pageCursor{Kind: "stores", Scope: "sanaa", After: after, Revision: 4})
		original, err := base64.RawURLEncoding.DecodeString(raw)
		if err != nil {
			t.Fatal(err)
		}
		for _, ch := range alphabet {
			alias := raw[:len(raw)-1] + string(ch)
			if alias == raw {
				continue
			}
			b, e := base64.RawURLEncoding.DecodeString(alias)
			if e == nil && string(b) == string(original) {
				found = true
				if _, e := resolveCursorForTest(alias, "stores", "sanaa", 4); e != errInvalid {
					t.Fatalf("base64 alias admitted: %v", e)
				}
			}
		}
	}
	if !found {
		t.Fatal("no pad-bit alias exercised")
	}
	for _, bad := range []string{"a=", "a\nb", strings.Repeat("a", 513), "a"} {
		if _, err := resolveCursorForTest(bad, "stores", "sanaa", 4); err != errInvalid {
			t.Fatalf("bad wire admitted: %q %v", bad, err)
		}
	}
}

func TestPublicCursorParameterAdmission(t *testing.T) {
	for _, tc := range []struct {
		kind, scope, path string
	}{
		{"cities", "active", "/v1/public/cities?limit=1"},
		{"verticals", "sanaa", "/v1/public/verticals?city_id=sanaa"},
		{"stores", "sanaa", "/v1/public/stores?city_id=sanaa"},
		{"offers", "store-a", "/v1/public/stores/store-a/offers?limit=1"},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			server := httptest.NewServer(&Server{})
			t.Cleanup(server.Close)
			for _, test := range []struct{ name, raw string }{
				{"invalid-base64", "a"},
				{"invalid-json", base64.RawURLEncoding.EncodeToString([]byte("not json"))},
				{"wrong-kind", makeCursor(pageCursor{Kind: "other", Scope: tc.scope, After: "entry-a", Revision: 1})},
				{"wrong-scope", makeCursor(pageCursor{Kind: tc.kind, Scope: "other", After: "entry-a", Revision: 1})},
				{"invalid-anchor", makeCursor(pageCursor{Kind: tc.kind, Scope: tc.scope, After: "../entry-a", Revision: 1})},
				{"zero-revision", makeCursor(pageCursor{Kind: tc.kind, Scope: tc.scope, After: "entry-a", Revision: 0})},
				{"unsafe-revision", makeCursor(pageCursor{Kind: tc.kind, Scope: tc.scope, After: "entry-a", Revision: jsonwire.MaxExactInteger + 1})},
				{"int64-max", makeCursor(pageCursor{Kind: tc.kind, Scope: tc.scope, After: "entry-a", Revision: math.MaxInt64})},
			} {
				t.Run(test.name, func(t *testing.T) {
					var failure map[string]string
					readDiscoveryJSON(t, server, tc.path+"&cursor="+test.raw, 400, &failure)
					if failure["error"] != "INVALID_CURSOR" {
						t.Fatalf("wrong rejection: %v", failure)
					}
				})
			}
			var failure map[string]string
			readDiscoveryJSON(t, server, tc.path+"&cursor="+makeCursor(pageCursor{Kind: tc.kind, Scope: tc.scope, After: "entry-a", Revision: jsonwire.MaxExactInteger}), 503, &failure)
			if failure["error"] != "OWNER_UNAVAILABLE" {
				t.Fatalf("valid cursor should require owner: %v", failure)
			}
		})
	}
	for _, tc := range []struct {
		query string
		want  bool
	}{
		{"", true}, {"?cursor=abc-_", true}, {"?cursor=", false}, {"?cursor=abc&cursor=def", false},
		{"?cursor=abc%0A", false}, {"?cursor=abc%3D", false}, {"?cursor=" + strings.Repeat("a", 513), false},
	} {
		r := httptest.NewRequest("GET", "/v1/public/cities"+tc.query, nil)
		values, present := r.URL.Query()["cursor"]
		got := !present || len(values) == 1 && validPublicCursorWire(values[0])
		if got != tc.want {
			t.Fatalf("%q: %v", tc.query, got)
		}
	}
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{{errInvalid, 400, "INVALID_CURSOR"}, {errStale, 409, "STALE_CURSOR"}} {
		w := httptest.NewRecorder()
		cursorError(w, tc.err)
		if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.code) {
			t.Fatalf("unexpected cursor response: %d %s", w.Code, w.Body.String())
		}
	}
}

func TestPublicCursorOwnerHTTP(t *testing.T) {
	_, server := seededDiscoveryFixture(t)
	for _, tc := range []struct{ kind, scope, after, path string }{
		{"cities", "active", "aden", "/v1/public/cities?limit=1"},
		{"verticals", "sanaa", "grocery", "/v1/public/verticals?city_id=sanaa&limit=1"},
		{"stores", "sanaa", "market-sanaa", "/v1/public/stores?city_id=sanaa&limit=1"},
		{"offers", "market-sanaa", "rice-1", "/v1/public/stores/market-sanaa/offers?limit=1"},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			var first page[any]
			readDiscoveryJSON(t, server, tc.path, 200, &first)
			if first.Revision <= 0 {
				t.Fatalf("missing real owner revision: %d", first.Revision)
			}
			raw := makeCursor(pageCursor{Kind: tc.kind, Scope: tc.scope, After: tc.after, Revision: first.Revision})
			if first.NextCursor != "" {
				raw = first.NextCursor
			}
			var next page[any]
			readDiscoveryJSON(t, server, tc.path+"&cursor="+raw, 200, &next)
			doc, err := base64.RawURLEncoding.DecodeString(raw)
			if err != nil {
				t.Fatal(err)
			}
			ambiguous := string(doc[:len(doc)-1]) + ",\"extra\":true}"
			bad := base64.RawURLEncoding.EncodeToString([]byte(ambiguous))
			var failure map[string]string
			readDiscoveryJSON(t, server, tc.path+"&cursor="+bad, 400, &failure)
			if failure["error"] != "INVALID_CURSOR" {
				t.Fatalf("bad cursor error: %v", failure)
			}
			stale := makeCursor(pageCursor{Kind: tc.kind, Scope: tc.scope, After: tc.after, Revision: first.Revision + 1})
			failure = nil
			readDiscoveryJSON(t, server, tc.path+"&cursor="+stale, 409, &failure)
			if failure["error"] != "STALE_CURSOR" {
				t.Fatalf("stale cursor error: %v", failure)
			}
		})
	}
}
