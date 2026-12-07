package policies

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/identityaccess"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/publicid"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeaccess"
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

func (s *PostgresPolicySource) ReadRegistrationPolicyHistory(
	ctx context.Context, cityID, relation string, limit int, before int64,
) (StoreRegistrationPolicyHistoryPage, error) {
	if !publicid.Valid(cityID) || !storeaccess.ValidRelation(relation) ||
		limit < 1 || limit > 50 || before < 0 {
		return StoreRegistrationPolicyHistoryPage{}, storeaccess.ErrRegistrationInvalid
	}
	tx, err := s.beginRegistrationPolicy(ctx, false)
	if err != nil {
		return StoreRegistrationPolicyHistoryPage{}, err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT c.city_id,c.relation,c.result_version,c.enabled,c.terms_version,
			c.actor_id,c.change_reason,c.applied_at
		FROM store_registration_policy_commands c
		WHERE c.city_id=$1 AND c.relation=$2
		  AND ($3::bigint=0 OR c.result_version<$3)
		ORDER BY c.result_version DESC LIMIT $4`, cityID, relation, before, limit+1)
	if err != nil {
		return StoreRegistrationPolicyHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	result := StoreRegistrationPolicyHistoryPage{
		CityID: cityID, Relation: relation,
		Entries: make([]StoreRegistrationPolicyHistoryEntry, 0, limit),
	}
	previous := int64(0)
	for rows.Next() {
		var entry StoreRegistrationPolicyHistoryEntry
		var rowCity, rowRelation string
		if err = rows.Scan(&rowCity, &rowRelation, &entry.Version, &entry.Enabled, &entry.TermsVersion,
			&entry.ChangedByActor, &entry.ChangeReason, &entry.UpdatedAt); err != nil {
			break
		}
		entry.UpdatedAt = entry.UpdatedAt.UTC()
		if rowCity != cityID || rowRelation != relation ||
			!validRegistrationRecord(entry.Version, entry.Enabled, entry.TermsVersion, entry.ChangedByActor, entry.ChangeReason, entry.UpdatedAt, true) ||
			(before != 0 && entry.Version >= before) || (previous != 0 && entry.Version >= previous) {
			err = storeaccess.ErrStoreOwnerUnavailable
			break
		}
		previous = entry.Version
		if len(result.Entries) < limit {
			result.Entries = append(result.Entries, entry)
		} else {
			result.NextBeforeVersion = strconv.FormatInt(result.Entries[len(result.Entries)-1].Version, 10)
			break
		}
	}
	scanErr := rows.Err()
	closeErr := rows.Close()
	if err != nil || scanErr != nil || closeErr != nil {
		return StoreRegistrationPolicyHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	if err := tx.Commit(); err != nil {
		return StoreRegistrationPolicyHistoryPage{}, storeaccess.ErrStoreOwnerUnavailable
	}
	return result, nil
}

func storeRegistrationPolicyHistoryHandler(identity identityaccess.Sessions, s *PostgresPolicySource) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		limit, before, ok := jsonwire.VersionHistoryParams(r.URL.RawQuery)
		if !ok || !jsonwire.ReadEmpty(r) ||
			!publicid.Valid(r.PathValue("cityID")) ||
			!storeaccess.ValidRelation(r.PathValue("relation")) {
			storeaccess.WriteFailure(w, storeaccess.ErrRegistrationInvalid)
			return
		}
		// Pagination selectors were validated above; authorize the original
		// request without rewriting its URL or relaxing the write boundary.
		authority := policyAuthority{identity: identity, operation: "listOperatorStoreRegistrationPolicyHistory", queryAllowed: ok}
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
			storeaccess.WriteFailure(w, err)
			return
		}
		jsonwire.WriteJSON(w, http.StatusOK, result)
	}
}
