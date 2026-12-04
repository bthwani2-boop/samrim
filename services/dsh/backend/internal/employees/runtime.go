package employees

import (
	"context"
	"database/sql"
	"errors"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeavailability"
)

// VerifyRuntime admits the actual storage used by employee routes. Both the
// development preflight and the serving constructor use this catalog-only check.
func VerifyRuntime(ctx context.Context, db *sql.DB, schema string) error {
	if db == nil || !ownerschema.Isolated(schema) {
		return errors.New("employee directory requires isolated DSH storage")
	}
	var ready bool
	err := db.QueryRowContext(ctx, `WITH requirements(relation, privilege, columns) AS (VALUES
		('employees','SELECT',ARRAY['id','employer_kind','employer_id','display_name','department','job_title','start_date','end_date','profile_version']),
		('employees','INSERT',ARRAY['employer_kind','employer_id','display_name','department','job_title','start_date']),
		('employees','UPDATE',ARRAY['display_name','department','job_title','profile_version']),
		('employee_registration_audit','SELECT',ARRAY['employer_kind','employer_id','employee_id','acting_actor_id','operation_id','request_hash','recorded_at']),
		('employee_registration_audit','INSERT',ARRAY['employer_kind','employer_id','employee_id','acting_actor_id','operation_id','request_hash']),
		('employee_profile_changes','SELECT',ARRAY['employer_kind','employer_id','employee_id','version','acting_actor_id','recorded_at','reason','old_display_name','old_department','old_job_title','new_display_name','new_department','new_job_title']),
		('employee_profile_changes','INSERT',ARRAY['employer_kind','employer_id','employee_id','version','acting_actor_id','reason','old_display_name','old_department','old_job_title','new_display_name','new_department','new_job_title']),
		('stores','SELECT',ARRAY['id','owner_actor_id'])
	)
	SELECT ((pg_catalog.current_database()=$2 AND current_user=$3) OR
		(pg_catalog.current_database()=$4 AND current_user=$5)) AND session_user=current_user
		AND pg_catalog.has_schema_privilege(pg_catalog.to_regnamespace($1::text),'USAGE') IS TRUE
		AND pg_catalog.has_function_privilege(pg_catalog.to_regprocedure(pg_catalog.format('%I.valid_actor_id(text)',$1::text)),'EXECUTE') IS TRUE
		AND pg_catalog.has_any_column_privilege(pg_catalog.to_regclass(pg_catalog.format('%I.stores',$1::text)),'UPDATE') IS TRUE
		AND NOT EXISTS (
			SELECT 1 FROM requirements r CROSS JOIN LATERAL pg_catalog.unnest(r.columns) AS col(name)
			LEFT JOIN pg_catalog.pg_class c ON c.oid=pg_catalog.to_regclass(pg_catalog.format('%I.%I',$1::text,r.relation)) AND c.relkind='r'
			LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attname=col.name AND a.attnum>0 AND NOT a.attisdropped
			WHERE pg_catalog.has_column_privilege(c.oid,a.attnum,r.privilege) IS DISTINCT FROM true
		)`, schema, storeavailability.DevelopmentDatabase, storeavailability.DevelopmentRuntimeRole,
		storeavailability.RegressionDatabase, storeavailability.RegressionOwnerRole).Scan(&ready)
	if err != nil || !ready {
		return errors.New("isolated employee directory migration unavailable")
	}
	return nil
}
