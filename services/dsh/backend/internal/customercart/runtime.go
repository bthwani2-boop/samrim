package customercart

import (
	"context"
	"database/sql"
	"errors"
	"fmt"

	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/ownerschema"
	"github.com/bthwani2-boop/samrim/services/dsh/backend/internal/storeavailability"
)

// VerifyRuntime checks the storage required by the mounted Customer routes
// without reading customer data or changing grants. In particular, a working
// public discovery projection does not establish that the draft routes can run.
func VerifyRuntime(ctx context.Context, db *sql.DB, schema string) error {
	if db == nil || !ownerschema.Isolated(schema) {
		return errors.New("Customer Cart requires isolated DSH storage")
	}
	var database, role string
	var sameRole, ready bool
	var relationFailures string
	err := db.QueryRowContext(ctx, `WITH required(relation, privilege) AS (VALUES
		('customer_carts','SELECT'), ('customer_carts','INSERT'), ('customer_carts','UPDATE'),
		('customer_cart_lines','SELECT'), ('customer_cart_lines','INSERT'), ('customer_cart_lines','DELETE'),
		('customer_cart_commands','SELECT'), ('customer_cart_commands','INSERT'),
		('customer_addresses','SELECT'), ('customer_addresses','INSERT'), ('customer_addresses','UPDATE'),
		('customer_favorite_stores','SELECT'), ('customer_favorite_stores','INSERT'), ('customer_favorite_stores','DELETE'),
		('checkout_intents','SELECT'), ('checkout_intents','INSERT'),
		('checkout_compositions','SELECT'), ('checkout_compositions','INSERT'),
		('checkout_composition_children','SELECT'), ('checkout_composition_children','INSERT'),
		('orders','SELECT'), ('order_transitions','SELECT'),
		('stores','SELECT'), ('customer_offer_states','SELECT'), ('service_cities','SELECT'), ('verticals','SELECT'),
		('offers','SELECT'), ('products','SELECT'), ('variants','SELECT'),
		('store_operational_availability','SELECT'), ('store_operational_weekly_hours','SELECT'),
		('service_city_delivery_policies','SELECT'), ('city_fulfillment_policy_versions','SELECT')
	), relations AS (
		SELECT relation, privilege, pg_catalog.to_regclass(pg_catalog.format('%I.%I',$1,relation)) AS object_id
		FROM required
	), missing AS (
		SELECT CASE WHEN object_id IS NULL THEN relation || ':missing'
			ELSE relation || ':' || privilege END AS requirement
		FROM relations
		WHERE pg_catalog.has_table_privilege(object_id,privilege) IS DISTINCT FROM true
	)
	SELECT pg_catalog.current_database(), current_user, session_user=current_user,
		COALESCE(pg_catalog.has_schema_privilege(pg_catalog.to_regnamespace($1),'USAGE'), false)
		AND COALESCE(pg_catalog.has_schema_privilege(pg_catalog.to_regnamespace('public'),'USAGE'), false)
		AND NOT EXISTS (SELECT 1 FROM missing)
		AND COALESCE(pg_catalog.has_any_column_privilege(pg_catalog.to_regclass(pg_catalog.format('%I.stores',$1)),'UPDATE'), false)
		AND COALESCE(pg_catalog.has_any_column_privilege(pg_catalog.to_regclass(pg_catalog.format('%I.service_cities',$1)),'UPDATE'), false)
		AND COALESCE(pg_catalog.has_any_column_privilege(pg_catalog.to_regclass(pg_catalog.format('%I.verticals',$1)),'UPDATE'), false)
		AND COALESCE(pg_catalog.has_function_privilege(pg_catalog.to_regprocedure(pg_catalog.format('%I.valid_actor_id(text)',$1)),'EXECUTE'), false)
		AND COALESCE(pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('public.st_makepoint(double precision,double precision)'),'EXECUTE'), false)
		AND COALESCE(pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('public.st_setsrid(public.geometry,integer)'),'EXECUTE'), false)
		AND COALESCE(pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('public.st_distancesphere(public.geometry,public.geometry,double precision)'),'EXECUTE'), false),
		COALESCE((SELECT pg_catalog.string_agg(DISTINCT requirement, ', ' ORDER BY requirement) FROM missing), '')`, schema).
		Scan(&database, &role, &sameRole, &ready, &relationFailures)
	const unavailable = "Customer Cart requires its owner schema, PostGIS and serving privileges"
	if err != nil || !sameRole || !storeavailability.IsolatedCheckoutPrincipal(database, role) {
		return errors.New(unavailable)
	}
	if !ready {
		if relationFailures == "" {
			return errors.New(unavailable)
		}
		return fmt.Errorf("%s: %s", unavailable, relationFailures)
	}
	return nil
}
