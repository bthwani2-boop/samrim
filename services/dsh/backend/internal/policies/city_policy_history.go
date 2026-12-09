package policies

import (
	"context"
	"net/http"
	"strconv"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
)

// History is the existing DSH immutable audit, including inactive cities;
// viewing a past policy does not admit any current operation.
type CityPolicyHistoryPage struct {
	CityID            string       `json:"cityId"`
	Entries           []CityPolicy `json:"entries"`
	NextBeforeVersion string       `json:"nextBeforeVersion,omitempty"`
}

type CityPolicyHistoryReader interface {
	ReadCityPolicyHistory(context.Context, string, int, int64) (CityPolicyHistoryPage, error)
}

func (source *PostgresPolicySource) ReadCityPolicyHistory(ctx context.Context, city string, limit int, before int64) (CityPolicyHistoryPage, error) {
	if !publicid.Valid(city) || limit < 1 || limit > 50 || !jsonwire.ValidCounter(before) {
		return CityPolicyHistoryPage{}, storeaccess.ErrInvalidChange
	}
	if source == nil || source.db == nil {
		return CityPolicyHistoryPage{}, storeaccess.ErrPolicyUnavailable
	}
	tx, err := source.beginPolicyTransaction(ctx, false)
	if err != nil {
		return CityPolicyHistoryPage{}, storeaccess.ErrPolicyUnavailable
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT city_id,version,max_pause_seconds,max_preparation_minutes,
 acting_actor_id,reason,changed_at FROM store_operational_limits_audit
 WHERE city_id=$1 AND ($2::bigint=0 OR version<$2)
 ORDER BY version DESC LIMIT $3`, city, before, limit+1)
	if err != nil {
		return CityPolicyHistoryPage{}, storeaccess.ErrPolicyUnavailable
	}
	defer rows.Close()
	page := CityPolicyHistoryPage{CityID: city, Entries: make([]CityPolicy, 0, limit)}
	previous := cityPolicyHistoryUpperBound(before)
	for rows.Next() {
		entry, err := scanCityPolicyRow(rows)
		if err != nil || entry.CityID != city || entry.Version >= previous {
			return CityPolicyHistoryPage{}, storeaccess.ErrPolicyUnavailable
		}
		if len(page.Entries) == limit {
			page.NextBeforeVersion = strconv.FormatInt(page.Entries[len(page.Entries)-1].Version, 10)
			break
		}
		previous = entry.Version
		page.Entries = append(page.Entries, entry)
	}
	if rows.Err() != nil || rows.Close() != nil || tx.Commit() != nil {
		return CityPolicyHistoryPage{}, storeaccess.ErrPolicyUnavailable
	}
	return page, nil
}

func cityPolicyHistoryUpperBound(before int64) int64 {
	if before == 0 {
		return jsonwire.MaxExactInteger + 1
	}
	return before
}

func validCityPolicyHistoryPage(page CityPolicyHistoryPage, city string, limit int, before int64) bool {
	if page.CityID != city || page.Entries == nil || len(page.Entries) > limit {
		return false
	}
	previous := cityPolicyHistoryUpperBound(before)
	for _, entry := range page.Entries {
		if !validCityPolicyProjection(entry, city) || entry.Version >= previous {
			return false
		}
		previous = entry.Version
	}
	return page.NextBeforeVersion == "" ||
		(len(page.Entries) == limit && page.NextBeforeVersion == strconv.FormatInt(previous, 10))
}

func cityPolicyHistoryHandler(identity identityaccess.Sessions, reader CityPolicyHistoryReader) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		limit, before, ok := jsonwire.VersionHistoryParams(r.URL.RawQuery)
		if !ok || before > jsonwire.MaxExactInteger || !jsonwire.ReadEmpty(r) {
			storeaccess.WriteFailure(w, storeaccess.ErrInvalidChange)
			return
		}
		authority := policyAuthority{identity: identity, operation: "listCityStoreOperationalPolicyHistory", queryAllowed: ok}
		actor, ok := authority.admit(w, r)
		if !ok {
			return
		}
		page, err := reader.ReadCityPolicyHistory(r.Context(), r.PathValue("cityID"), limit, before)
		if !authority.recheck(w, r, actor) {
			return
		}
		if err != nil {
			storeaccess.WriteFailure(w, err)
			return
		}
		if !validCityPolicyHistoryPage(page, r.PathValue("cityID"), limit, before) {
			storeaccess.WriteFailure(w, storeaccess.ErrPolicyUnavailable)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, page)
	}
}
