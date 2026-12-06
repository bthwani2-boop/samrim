package stores

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/jsonwire"
	"github.com/lib/pq"
)

// CustomerStoreRelationsSQL names the original Store, city and vertical
// rows with fixed aliases s, c, v. Consumers retain their existing snapshot,
// locking and projection semantics. Only the schema identifier is interpolated.
func CustomerStoreRelationsSQL(schema string) string {
	quoted := pq.QuoteIdentifier(schema)
	return quoted + `.stores s
 JOIN ` + quoted + `.service_cities c ON c.id=s.city_id
 JOIN ` + quoted + `.verticals v ON v.id=s.vertical_id`
}

// CustomerStoreVisibleSQL is the Store owner's visibility predicate over
// CustomerStoreRelationsSQL, not authority for fulfillment or payment.
const CustomerStoreVisibleSQL = "s.published AND c.active AND v.active"

// PublicStoresSQL is the owner projection shared by public discovery and
// checkout. Visibility, selection and ordering are identical in both modes.
// Disabled schedules never reference the optional operational relations.
// An open schedule does not authorize fulfillment or payment.
func PublicStoresSQL(schema string, includeSchedule bool) string {
	quoted := pq.QuoteIdentifier(schema)
	schedule := "NULL::jsonb"
	if includeSchedule {
		schedule = `(SELECT CASE
 WHEN a.paused_until > transaction_timestamp() THEN jsonb_build_object('version',a.version,'pausedUntil',a.paused_until)
 WHEN a.preparation_minutes IS NOT NULL AND a.store_timezone=c.timezone_name THEN
 jsonb_build_object('version',a.version,'timezone',a.store_timezone,'weekly',COALESCE(
 (SELECT jsonb_agg(jsonb_build_object('weekday',h.weekday,'opens',h.opens_minute,'closes',h.closes_minute))
 FROM ` + quoted + `.store_operational_weekly_hours h WHERE h.store_id=a.store_id),'[]'::jsonb))
 END FROM ` + quoted + `.store_operational_availability a WHERE a.store_id=s.id)`
	}
	return `SELECT s.id,s.name,s.city_id,s.vertical_id,` + schedule + `,
 transaction_timestamp()
 FROM ` + CustomerStoreRelationsSQL(schema) + `
 WHERE ` + CustomerStoreVisibleSQL + `
   AND (($1::text<>'' AND s.id=$1) OR ($1='' AND s.relation='MARKETPLACE'
     AND s.city_id=$2 AND s.id>$3
     AND ($4='' OR strpos(translate(lower(normalize(s.name)), $7, $8),
       NULLIF(translate(lower(normalize($4)), $7, $8), ''))>0)
     AND ($5='' OR s.vertical_id=$5)))
 ORDER BY s.id LIMIT $6`
}

// ReadCustomerSchedule selects one visible Store in the caller's existing
// repeatable-read owner transaction; it never opens a second snapshot.
func ReadCustomerSchedule(ctx context.Context, tx *sql.Tx, schema, storeID string) (CustomerScheduleEvidence, error) {
	var id, name, cityID, verticalID string
	var raw []byte
	var now time.Time
	// Exact Store lookup does not use the marketplace search selectors.
	err := tx.QueryRowContext(ctx, PublicStoresSQL(schema, true), storeID, "", "", "", "", 1, "", "").
		Scan(&id, &name, &cityID, &verticalID, &raw, &now)
	if err != nil {
		return CustomerScheduleEvidence{}, err
	}
	return EvaluateCustomerSchedule(now, raw), nil
}

type CustomerScheduleEvidence struct {
	Status      string     `json:"status"`
	Version     int64      `json:"version,omitempty"`
	PausedUntil *time.Time `json:"pausedUntil,omitempty"`
}

func EvaluateCustomerSchedule(now time.Time, raw []byte) CustomerScheduleEvidence {
	unavailable := CustomerScheduleEvidence{Status: "UNAVAILABLE"}
	var hours struct {
		Version     int64          `json:"version"`
		PausedUntil *string        `json:"pausedUntil"`
		Timezone    string         `json:"timezone"`
		Weekly      []WeeklyWindow `json:"weekly"`
	}
	if json.Unmarshal(raw, &hours) != nil || !jsonwire.ValidVersion(hours.Version) {
		return unavailable
	}
	if hours.PausedUntil != nil {
		// SQL emits a persisted timestamptz. Reject any inconsistent projection
		// before a lossy time parse could make it appear representable.
		rawPause := *hours.PausedUntil
		if !pauseWireFitsStorage(rawPause) {
			return unavailable
		}
		parsed, err := time.Parse(time.RFC3339Nano, rawPause)
		if err != nil {
			return unavailable
		}
		expires := parsed.UTC()
		if !expires.After(now) || expires.Year() < 1 || expires.Year() > 9999 {
			return unavailable
		}
		return CustomerScheduleEvidence{Status: "PAUSED", Version: hours.Version, PausedUntil: &expires}
	}
	if hours.Weekly == nil {
		return unavailable
	}
	open, err := WithinWeeklyHours(now, hours.Timezone, hours.Weekly)
	if err != nil {
		return unavailable
	}
	if open {
		return CustomerScheduleEvidence{Status: "OPEN_BY_SCHEDULE", Version: hours.Version}
	}
	return CustomerScheduleEvidence{Status: "CLOSED_BY_SCHEDULE", Version: hours.Version}
}
