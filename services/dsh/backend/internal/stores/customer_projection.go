package stores

import "github.com/lib/pq"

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
	schedule := "NULL::jsonb"
	if includeSchedule {
		schedule = customerScheduleSQL(schema)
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
