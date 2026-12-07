package stores

// CustomerStoreRelationsSQL names the original Store, city and vertical rows.
// Every consumer uses the DSH owner's already-bound transaction.
const CustomerStoreRelationsSQL = `stores s
 JOIN service_cities c ON c.id=s.city_id
 JOIN verticals v ON v.id=s.vertical_id`

// CustomerStoreVisibleSQL owns visibility, not fulfillment or payment admission.
const CustomerStoreVisibleSQL = "s.published AND c.active AND v.active"

const publicStoresSelectSQL = `SELECT s.id,s.name,s.city_id,s.vertical_id,`
const publicStoresTailSQL = `,
 transaction_timestamp()
 FROM ` + CustomerStoreRelationsSQL + `
 WHERE ` + CustomerStoreVisibleSQL + `
   AND (($1::text<>'' AND s.id=$1) OR ($1='' AND s.relation='MARKETPLACE'
     AND s.city_id=$2 AND s.id>$3
     AND ($4='' OR strpos(translate(lower(normalize(s.name)), $7, $8),
       NULLIF(translate(lower(normalize($4)), $7, $8), ''))>0)
     AND ($5='' OR s.vertical_id=$5)))
 ORDER BY s.id LIMIT $6`

// Disabled schedules must not reference optional operational relations.
// Both constants preserve the same Store visibility and bound selectors.
const PublicStoresWithoutScheduleSQL = publicStoresSelectSQL + "NULL::jsonb" + publicStoresTailSQL
const PublicStoresWithScheduleSQL = publicStoresSelectSQL + customerScheduleSQL + publicStoresTailSQL
