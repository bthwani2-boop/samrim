package storeavailability

import (
	"context"
	"errors"

	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/lib/pq"
)

// Registration policy audit is sourced exclusively from immutable DSH commands.
// Versions predating the audit migration are not manufactured as historical events.
type StoreRegistrationPolicyHistoryEntry struct {
	Version        int64     `json:"version"`
	Enabled        bool      `json:"enabled"`
	TermsVersion   string    `json:"termsVersion"`
	ChangedByActor string    `json:"changedByActor"`
	ChangeReason   string    `json:"changeReason"`
	UpdatedAt      time.Time `json:"updatedAt"`
}

type StoreRegistrationPolicyHistoryPage struct {
	CityID            string                                `json:"cityId"`
	Relation          string                                `json:"relation"`
	Entries           []StoreRegistrationPolicyHistoryEntry `json:"entries"`
	NextBeforeVersion string                                `json:"nextBeforeVersion,omitempty"`
}

var policyPositiveDecimal = regexp.MustCompile(`^[1-9][0-9]{0,18}$`)

// The three version-history consumers accept at most two actual selectors.
// net/url intentionally ignores empty query segments; reject them before
// decoding, while preserving normal percent-encoded values and key ordering.
func policyHistoryParams(raw string) (limit int, before int64, ok bool) {
	if raw == "" {
		return 20, 0, true
	}
	first, rest, separated := strings.Cut(raw, "&")
	if first == "" || (separated && (rest == "" || strings.Contains(rest, "&"))) {
		return 0, 0, false
	}
	values, err := url.ParseQuery(raw)
	if err != nil {
		return 0, 0, false
	}
	limit = 20
	for key, entries := range values {
		if len(entries) != 1 || (key != "limit" && key != "beforeVersion") {
			return 0, 0, false
		}
		if !policyPositiveDecimal.MatchString(entries[0]) {
			return 0, 0, false
		}
		number, err := strconv.ParseInt(entries[0], 10, 64)
		if err != nil {
			return 0, 0, false
		}
		switch key {
		case "limit":
			if number > 50 {
				return 0, 0, false
			}
			limit = int(number)
		case "beforeVersion":
			before = number
		}
	}
	return limit, before, true
}

func (s *MerchantStoreRegistrar) ReadRegistrationPolicyHistory(
	ctx context.Context, cityID, relation string, limit int, before int64,
) (StoreRegistrationPolicyHistoryPage, error) {
	if !publicid.Valid(cityID) || !validRegistrationRelation(relation) ||
		limit < 1 || limit > 50 || before < 0 {
		return StoreRegistrationPolicyHistoryPage{}, ErrRegistrationInvalid
	}
	rows, err := s.grants.db.QueryContext(ctx, `SELECT c.city_id,c.relation,c.result_version,c.enabled,c.terms_version,
			c.actor_id,c.change_reason,c.applied_at
		FROM `+pq.QuoteIdentifier(s.grants.schema)+`.store_registration_policy_commands c
		WHERE c.city_id=$1 AND c.relation=$2
		  AND ($3::bigint=0 OR c.result_version<$3)
		ORDER BY c.result_version DESC LIMIT $4`, cityID, relation, before, limit+1)
	if err != nil {
		return StoreRegistrationPolicyHistoryPage{}, ErrStoreOwnerUnavailable
	}
	result := StoreRegistrationPolicyHistoryPage{
		CityID: cityID, Relation: relation,
		Entries: make([]StoreRegistrationPolicyHistoryEntry, 0, limit),
	}
	for rows.Next() {
		var entry StoreRegistrationPolicyHistoryEntry
		var rowCity, rowRelation string
		if err = rows.Scan(&rowCity, &rowRelation, &entry.Version, &entry.Enabled, &entry.TermsVersion,
			&entry.ChangedByActor, &entry.ChangeReason, &entry.UpdatedAt); err != nil {
			break
		}
		if rowCity != cityID || rowRelation != relation || !validRegistrationRevision(entry.Version, entry.Enabled) {
			err = ErrStoreOwnerUnavailable
			break
		}
		if len(result.Entries) < limit {
			entry.UpdatedAt = entry.UpdatedAt.UTC()
			result.Entries = append(result.Entries, entry)
		} else {
			result.NextBeforeVersion = strconv.FormatInt(result.Entries[len(result.Entries)-1].Version, 10)
			break
		}
	}
	scanErr := rows.Err()
	closeErr := rows.Close()
	if err != nil || scanErr != nil || closeErr != nil {
		return StoreRegistrationPolicyHistoryPage{}, ErrStoreOwnerUnavailable
	}
	return result, nil
}

func storeRegistrationPolicyHistoryHandler(s *MerchantStoreRegistrar) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		limit, before, ok := policyHistoryParams(r.URL.RawQuery)
		if !ok || r.URL.ForceQuery || r.ContentLength != 0 || len(r.TransferEncoding) != 0 ||
			!publicid.Valid(r.PathValue("cityID")) ||
			!validRegistrationRelation(r.PathValue("relation")) {
			writeRegistrationFailure(w, ErrRegistrationInvalid)
			return
		}
		// Pagination selectors were validated above; authorize the original
		// request without rewriting its URL or relaxing the write boundary.
		authority := policyAuthority{identity: s.identity, operation: "listOperatorStoreRegistrationPolicyHistory", queryAllowed: ok}
		actor, allowed := authority.admit(w, r)
		if !allowed {
			return
		}
		result, err := s.ReadRegistrationPolicyHistory(r.Context(),
			r.PathValue("cityID"), r.PathValue("relation"), limit, before)
		if !authority.recheck(w, r, actor) {
			return
		}
		if err != nil {
			if errors.Is(err, ErrRegistrationInvalid) {
				writeRegistrationFailure(w, err)
			} else {
				writeFailure(w, err)
			}
			return
		}
		writeJSON(w, http.StatusOK, result)
	}
}
