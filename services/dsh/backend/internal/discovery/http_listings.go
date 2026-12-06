package discovery

import (
	"context"
	"crypto/sha256"
	"fmt"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

// listVerticals projects the DSH vertical identities with currently published
// MARKETPLACE Stores. It never creates a second taxonomy or checkout decision.
func (s *Server) listVerticals(ctx context.Context, w http.ResponseWriter, r *http.Request) {
	sel, code := readPublicListSelection(r.URL.RawQuery, publicVerticals, "")
	if code != "" {
		errorJSON(w, 400, code)
		return
	}
	city, limit, cursor := sel.city, sel.limit, sel.cursor
	tx, err := s.Owner.viewTx(ctx)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	defer tx.Rollback()
	rev, err := s.Owner.revision(ctx, tx)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	after, err := cursor.after(rev)
	if err != nil {
		cursorError(w, err)
		return
	}
	rows, err := tx.QueryContext(ctx, `SELECT v.id, COUNT(s.id) FROM `+pq.QuoteIdentifier(s.Owner.Schema)+`.stores s
		JOIN `+pq.QuoteIdentifier(s.Owner.Schema)+`.verticals v ON v.id=s.vertical_id
		JOIN `+pq.QuoteIdentifier(s.Owner.Schema)+`.service_cities c ON c.id=s.city_id
		WHERE s.city_id=$1 AND c.active AND v.active AND s.published
		  AND s.relation='MARKETPLACE' AND v.id>$2
		GROUP BY v.id ORDER BY v.id LIMIT $3`, city, after, limit+1)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	items := make([]publicVerticalSummary, 0, limit+1)
	for rows.Next() {
		var item publicVerticalSummary
		if e := rows.Scan(&item.ID, &item.StoreCount); e != nil {
			err = e
			break
		}
		items = append(items, item)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	if err = tx.Commit(); err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	result := page[publicVerticalSummary]{Items: items, Revision: rev}
	if len(items) > limit {
		result.Items = items[:limit]
		result.NextCursor = makeCursor(pageCursor{Kind: sel.kind, Scope: sel.scope, After: items[limit-1].ID, Revision: rev})
	}
	jsonwire.WriteJSON(w, 200, result, jsonwire.ErrorResponse)
}

// A listing's decoded selectors, scope and continuation are admitted together
// before any owner transaction. The native URL parser is called once.
type publicListSelection struct {
	kind, city, vertical, search, scope string
	limit                               int
	cursor                              pageCursor
}

func readPublicListSelection(raw string, route publicRouteKind, storeID string) (publicListSelection, string) {
	var sel publicListSelection
	values, err := url.ParseQuery(raw)
	if err != nil {
		switch route {
		case publicStores, publicOffers:
			return sel, "INVALID_SEARCH"
		case publicMarketplaceOffers:
			if !publicid.Valid(values.Get("city_id")) {
				return sel, "INVALID_CITY"
			}
			return sel, "INVALID_VERTICAL"
		default:
			return sel, "INVALID_REQUEST"
		}
	}
	switch route {
	case publicCities:
		sel.kind, sel.scope = "cities", "active"
	case publicVerticals:
		sel.kind = "verticals"
	case publicStores:
		sel.kind = "stores"
	case publicMarketplaceOffers:
		sel.kind = "marketplace-offers"
	case publicOffers:
		sel.kind, sel.scope = "offers", storeID
	default:
		return sel, "INVALID_REQUEST"
	}
	cityRequired := route == publicVerticals || route == publicStores || route == publicMarketplaceOffers
	searchAllowed := route == publicStores || route == publicMarketplaceOffers || route == publicOffers
	verticalAllowed := route == publicStores || route == publicMarketplaceOffers
	if cityRequired {
		sel.city = values.Get("city_id")
		sel.scope = sel.city
	}
	if route == publicMarketplaceOffers && !publicid.Valid(sel.city) {
		return sel, "INVALID_CITY"
	}
	verticalValid := true
	if verticalAllowed {
		sel.vertical, verticalValid = publicVertical(values)
	}
	if route == publicMarketplaceOffers && !verticalValid {
		return sel, "INVALID_VERTICAL"
	}
	var valid bool
	if searchAllowed {
		sel.search, sel.scope, valid = publicSearch(values, sel.scope)
		if !valid {
			return sel, "INVALID_SEARCH"
		}
	}
	if !verticalValid {
		return sel, "INVALID_VERTICAL"
	}
	for key, supplied := range values {
		allowed := key == "limit" || key == "cursor" ||
			(key == "city_id" && cityRequired) ||
			(key == "q" && searchAllowed) ||
			(key == "vertical_id" && verticalAllowed)
		if !allowed || len(supplied) != 1 ||
			(key == "cursor" && route != publicCities && supplied[0] == "") {
			return sel, "INVALID_REQUEST"
		}
	}
	if route == publicVerticals && !values.Has("city_id") {
		return sel, "INVALID_REQUEST"
	}
	if cityRequired && !publicid.Valid(sel.city) {
		return sel, "INVALID_CITY"
	}
	if verticalAllowed {
		sel.scope = scopedStoreCursor(sel.scope, sel.vertical)
	}
	// Retain the cities endpoint's established cursor-first rejection order.
	sel.limit, valid = limitParam(values)
	sel.cursor, err = readPublicCursor(values, sel.kind, sel.scope)
	if route == publicCities && err != nil {
		return sel, "INVALID_CURSOR"
	}
	if !valid {
		return sel, "INVALID_LIMIT"
	}
	if err != nil {
		return sel, "INVALID_CURSOR"
	}
	return sel, ""
}

func limitParam(query url.Values) (int, bool) {
	values, present := query["limit"]
	if !present {
		return 20, true
	}
	if len(values) != 1 {
		return 0, false
	}
	n, valid := jsonwire.ParseCanonicalNonnegativeInt64(values[0])
	if !valid || n < 1 || n > 50 {
		return 0, false
	}
	return int(n), true
}

func (s *Server) listStores(ctx context.Context, w http.ResponseWriter, r *http.Request) {
	sel, code := readPublicListSelection(r.URL.RawQuery, publicStores, "")
	if code != "" {
		errorJSON(w, 400, code)
		return
	}
	city, vertical, search, limit, cursor := sel.city, sel.vertical, sel.search, sel.limit, sel.cursor
	tx, err := s.Owner.viewTx(ctx)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	defer tx.Rollback()
	rev, err := s.Owner.revision(ctx, tx)
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	after, err := cursor.after(rev)
	if err != nil {
		cursorError(w, err)
		return
	}
	rows, err := s.queryPublicStores(ctx, tx.QueryContext, publicStoreSelection{
		city: city, after: after, search: search, vertical: vertical, limit: limit + 1,
	})
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	items := make([]publicStore, 0, limit+1)
	for rows.Next() {
		st, e := scanPublicStore(rows.Scan)
		if e != nil {
			err = e
			break
		}
		items = append(items, st)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	if err = tx.Commit(); err != nil {
		errorJSON(w, 503, "OWNER_UNAVAILABLE")
		return
	}
	result := page[publicStore]{Items: items, Revision: rev}
	if len(items) > limit {
		result.Items = items[:limit]
		result.NextCursor = makeCursor(pageCursor{Kind: sel.kind, Scope: sel.scope, After: items[limit-1].ID, Revision: rev})
	}
	jsonwire.WriteJSON(w, 200, result, jsonwire.ErrorResponse)
}

// PostgreSQL translate maps the first four characters to bare Alef and drops
// the remaining characters: tatweel, common vowel marks and superscript Alef.
const (
	searchArabicVariants     = "أإآٱ\u0640\u064b\u064c\u064d\u064e\u064f\u0650\u0651\u0652\u0670"
	searchArabicReplacements = "اااا"
)

// Keep cursors bound to the trimmed input and matching rules. A cursor from
// the old matcher may have skipped newly matching results before its anchor.
func publicSearch(values url.Values, scope string) (string, string, bool) {
	if len(values["q"]) > 1 {
		return "", "", false
	}
	raw := values.Get("q")
	if !utf8.ValidString(raw) || utf8.RuneCountInString(raw) > 80 || strings.ContainsRune(raw, 0) {
		return "", "", false
	}
	search := strings.TrimSpace(raw)
	if search != "" {
		scope += fmt.Sprintf(":%x", sha256.Sum256([]byte("arabic-v1\x00"+search)))
	}
	return search, scope, true
}

// An optional vertical is an exact DSH-owned classification, not a client-side
// Store permission or evidence that this activity is currently available.
func publicVertical(values url.Values) (string, bool) {
	provided := values["vertical_id"]
	if len(provided) == 0 {
		return "", true
	}
	if len(provided) != 1 || !publicid.Valid(provided[0]) {
		return "", false
	}
	return provided[0], true
}

func scopedStoreCursor(scope, vertical string) string {
	if vertical == "" {
		return scope // Preserve existing unfiltered page cursors.
	}
	return scope + ":vertical:" + vertical
}
