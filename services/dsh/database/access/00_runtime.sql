-- Fresh DSH serving ACL. Apply transactionally as the database owner after
-- the baseline and PostGIS installation. Login activation remains separate.
DO $scope$
BEGIN
    IF current_database() <> 'bthwani_dsh_dev'
        OR current_user <> 'bthwani_dsh_owner'
        OR '__SCHEMA__' !~ '^dsh_test_[a-z0-9_]{1,54}$'
        OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database
            WHERE datname = current_database() AND datdba = current_user::regrole)
        OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace
            WHERE nspname = '__SCHEMA__' AND nspowner = current_user::regrole)
        OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension
            WHERE extname = 'postgis' AND extnamespace = 'public'::regnamespace)
        OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r
            WHERE r.rolname = 'bthwani_dsh_runtime'
                AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole
                    OR r.rolreplication OR r.rolbypassrls OR r.rolinherit)
                AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
                    WHERE m.member = r.oid OR m.roleid = r.oid)
                AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend d
                    WHERE d.refclassid = 'pg_catalog.pg_authid'::regclass
                        AND d.refobjid = r.oid AND d.deptype = 'o')
                AND pg_catalog.has_database_privilege(r.oid, current_database(), 'CONNECT')
                AND NOT pg_catalog.has_database_privilege(r.oid, current_database(), 'CREATE,TEMP,CONNECT WITH GRANT OPTION')
                AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_database d
                    WHERE d.datname IN ('bthwani_identity_dev', 'bthwani_wlt_dev')
                        AND pg_catalog.has_database_privilege(r.oid, d.oid, 'CONNECT'))
                AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
                    WHERE pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')))
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_roles peer
            WHERE peer.rolname IN ('bthwani_identity_runtime', 'bthwani_wlt_runtime')
                AND pg_catalog.has_database_privilege(peer.oid, current_database(), 'CONNECT'))
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = '__SCHEMA__' AND c.relkind IN ('r', 'p', 'f', 'v', 'm', 'S')
                AND (c.relowner <> current_user::regrole OR
                    CASE WHEN c.relkind = 'S'
                        THEN pg_catalog.has_sequence_privilege('bthwani_dsh_runtime', c.oid, 'USAGE,SELECT,UPDATE')
                        ELSE pg_catalog.has_table_privilege('bthwani_dsh_runtime', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
                        OR pg_catalog.has_any_column_privilege('bthwani_dsh_runtime', c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
                    END))
    THEN
        RAISE EXCEPTION 'DSH runtime access requires a fresh dedicated owner and restricted principal';
    END IF;
END;
$scope$;

REVOKE ALL ON SCHEMA __SCHEMA__ FROM PUBLIC;
GRANT USAGE ON SCHEMA __SCHEMA__, public TO bthwani_dsh_runtime;
GRANT EXECUTE ON FUNCTION __SCHEMA__.valid_actor_id(text) TO bthwani_dsh_runtime;
GRANT EXECUTE ON FUNCTION __SCHEMA__.advance_public_revision() TO bthwani_dsh_runtime;
GRANT EXECUTE ON FUNCTION __SCHEMA__.valid_store_profile_text(text,integer,integer) TO bthwani_dsh_runtime;

-- Notification intent is projected only by the committed audit trigger.
-- The serving role can read and acknowledge but cannot create or erase intent.
REVOKE ALL ON __SCHEMA__.actor_notifications FROM PUBLIC;
GRANT SELECT ON __SCHEMA__.actor_notifications TO bthwani_dsh_runtime;
GRANT UPDATE (read_at) ON __SCHEMA__.actor_notifications TO bthwani_dsh_runtime;

-- Device bindings are separate from immutable notification intent. The
-- serving repository may register, rotate and revoke a binding, but may
-- not rewrite its actor/role/device identity or erase it.
REVOKE ALL ON __SCHEMA__.actor_push_devices FROM PUBLIC;
GRANT SELECT ON __SCHEMA__.actor_push_devices TO bthwani_dsh_runtime;
GRANT INSERT (actor_id, actor_role, device_id, platform, provider, push_token, registered_at, revoked_at)
ON __SCHEMA__.actor_push_devices TO bthwani_dsh_runtime;
GRANT UPDATE (platform, provider, push_token, registered_at, revoked_at)
ON __SCHEMA__.actor_push_devices TO bthwani_dsh_runtime;

-- Explicit current owner read inventory. No default grants on future objects.
GRANT SELECT ON
    __SCHEMA__.public_revision, __SCHEMA__.service_cities,
    __SCHEMA__.service_city_delivery_policies, __SCHEMA__.service_city_delivery_policy_commands,
    __SCHEMA__.verticals, __SCHEMA__.stores, __SCHEMA__.customer_favorite_stores,
    __SCHEMA__.store_profile_commands, __SCHEMA__.products, __SCHEMA__.variants,
    __SCHEMA__.offers, __SCHEMA__.customer_offer_states,
    __SCHEMA__.catalog_draft_commands, __SCHEMA__.catalog_draft_edit_commands, __SCHEMA__.catalog_shared_product_commands,
    __SCHEMA__.catalog_import_runs, __SCHEMA__.catalog_import_outcomes,
    __SCHEMA__.catalog_categories, __SCHEMA__.catalog_category_commands, __SCHEMA__.catalog_vertical_commands,
    __SCHEMA__.store_operational_availability, __SCHEMA__.store_operational_weekly_hours,
    __SCHEMA__.store_operational_commands, __SCHEMA__.store_operational_audit,
    __SCHEMA__.store_operational_limits, __SCHEMA__.store_operational_limits_audit,
    __SCHEMA__.store_operational_policy_commands, __SCHEMA__.city_fulfillment_policy_versions,
    __SCHEMA__.store_registration_terms, __SCHEMA__.store_registration_policies,
    __SCHEMA__.store_registration_commands, __SCHEMA__.store_registration_policy_commands,
    __SCHEMA__.customer_carts, __SCHEMA__.customer_cart_lines, __SCHEMA__.customer_cart_commands, __SCHEMA__.checkout_intents, __SCHEMA__.checkout_compositions, __SCHEMA__.checkout_composition_children,
    __SCHEMA__.customer_addresses, __SCHEMA__.captain_standing,
    __SCHEMA__.captain_standing_commands, __SCHEMA__.captain_standing_audit,
    __SCHEMA__.captain_interest, __SCHEMA__.employees, __SCHEMA__.employee_registration_audit,
    __SCHEMA__.employee_profile_changes,
    __SCHEMA__.store_captain_invitations, __SCHEMA__.store_captain_invitation_outcomes,
    __SCHEMA__.store_captain_memberships, __SCHEMA__.store_captain_membership_audit,
    __SCHEMA__.open_store_captain_invitations, __SCHEMA__.active_store_captain_memberships,
    __SCHEMA__.dispatch_offers, __SCHEMA__.dispatch_offer_outcomes,
    __SCHEMA__.delivery_assignments, __SCHEMA__.delivery_assignment_releases,
    __SCHEMA__.active_delivery_assignments, __SCHEMA__.open_dispatch_offers,
    __SCHEMA__.store_handoff_confirmations, __SCHEMA__.captain_pickup_completions,
    __SCHEMA__.order_delivery_outcomes, __SCHEMA__.order_customer_pickups
TO bthwani_dsh_runtime;

-- Dispatch and custody commands run as the restricted serving principal.
-- Evidence tables are append-only; only membership lifecycle state is mutable.
GRANT INSERT ON
    __SCHEMA__.store_captain_invitations, __SCHEMA__.store_captain_invitation_outcomes,
    __SCHEMA__.store_captain_memberships, __SCHEMA__.store_captain_membership_audit,
    __SCHEMA__.dispatch_offers, __SCHEMA__.dispatch_offer_outcomes,
    __SCHEMA__.delivery_assignments, __SCHEMA__.delivery_assignment_releases,
    __SCHEMA__.store_handoff_confirmations, __SCHEMA__.captain_pickup_completions,
    __SCHEMA__.order_delivery_outcomes, __SCHEMA__.order_customer_pickups
TO bthwani_dsh_runtime;
GRANT UPDATE (status, version, source_invitation_id, changed_by_actor_id, change_reason, updated_at)
ON __SCHEMA__.store_captain_memberships TO bthwani_dsh_runtime;

GRANT EXECUTE ON FUNCTION __SCHEMA__.captain_standing_lock_key(text),
    __SCHEMA__.captain_standing_for_eligibility(text),
    __SCHEMA__.captain_standing_blocked(text),
    __SCHEMA__.invite_store_captain(text,text,text,text,text,text,timestamptz),
    __SCHEMA__.settle_expired_store_captain_invitations(text,text),
    __SCHEMA__.decide_store_captain_invitation(text,text,text,text),
    __SCHEMA__.change_store_captain_membership(text,text,bigint,text,text,text,text)
TO bthwani_dsh_runtime;
GRANT EXECUTE ON FUNCTION __SCHEMA__.require_approved_platform_captain(text),
    __SCHEMA__.issue_dispatch_offer(text,text,text,text,text,timestamptz),
    __SCHEMA__.accept_dispatch_offer(text,text,text,text),
    __SCHEMA__.decline_dispatch_offer(text,text,text),
    __SCHEMA__.release_delivery_assignment(text,text,text,text),
    __SCHEMA__.confirm_store_handoff(text,text,text,text,text,integer),
    __SCHEMA__.complete_captain_pickup(text,text,text,text),
    __SCHEMA__.record_delivery_outcome(text,text,text,text,text,text),
    __SCHEMA__.complete_customer_pickup(text,text,text,text,text,text)
TO bthwani_dsh_runtime;

-- Confirmed Order records and transitions are read-only until the real owner command is admitted.
GRANT SELECT ON __SCHEMA__.orders, __SCHEMA__.order_transitions, __SCHEMA__.order_stage_target_versions TO bthwani_dsh_runtime;

-- Target approval is append-only; the database owns identity and effective time.
GRANT INSERT (fulfillment_mode, stage, version, operation_id, target_minutes, warning_minutes, acting_actor_id, reason)
ON __SCHEMA__.order_stage_target_versions TO bthwani_dsh_runtime;
GRANT EXECUTE ON FUNCTION __SCHEMA__.lock_order_stage_target(text,text) TO bthwani_dsh_runtime;

-- Owner commands, append-only evidence and explicitly admitted synthetic seeding.
GRANT INSERT ON
    __SCHEMA__.service_cities, __SCHEMA__.service_city_delivery_policies,
    __SCHEMA__.service_city_delivery_policy_commands, __SCHEMA__.verticals,
    __SCHEMA__.stores, __SCHEMA__.customer_favorite_stores, __SCHEMA__.store_profile_commands,
    __SCHEMA__.products, __SCHEMA__.variants, __SCHEMA__.offers,
    __SCHEMA__.catalog_draft_commands, __SCHEMA__.catalog_draft_edit_commands, __SCHEMA__.catalog_shared_product_commands,
    __SCHEMA__.catalog_import_runs, __SCHEMA__.catalog_import_outcomes,
    __SCHEMA__.catalog_categories, __SCHEMA__.catalog_category_commands, __SCHEMA__.catalog_vertical_commands,
    __SCHEMA__.store_operational_availability, __SCHEMA__.store_operational_weekly_hours,
    __SCHEMA__.store_operational_commands, __SCHEMA__.store_operational_audit,
    __SCHEMA__.store_operational_limits, __SCHEMA__.store_operational_limits_audit,
    __SCHEMA__.store_operational_policy_commands, __SCHEMA__.city_fulfillment_policy_versions,
    __SCHEMA__.store_registration_terms, __SCHEMA__.store_registration_policies,
    __SCHEMA__.store_registration_commands, __SCHEMA__.store_registration_policy_commands,
    __SCHEMA__.customer_carts, __SCHEMA__.customer_cart_lines, __SCHEMA__.customer_cart_commands, __SCHEMA__.checkout_intents, __SCHEMA__.checkout_compositions, __SCHEMA__.checkout_composition_children,
    __SCHEMA__.customer_addresses, __SCHEMA__.captain_standing,
    __SCHEMA__.captain_standing_commands, __SCHEMA__.captain_standing_audit,
    __SCHEMA__.captain_interest, __SCHEMA__.employee_registration_audit,
    __SCHEMA__.employee_profile_changes
TO bthwani_dsh_runtime;

GRANT INSERT (employer_kind, employer_id, display_name, department, job_title, start_date)
ON __SCHEMA__.employees TO bthwani_dsh_runtime;

-- Mutable owner state. Command and audit rows remain append-only.
GRANT UPDATE ON
    __SCHEMA__.public_revision, __SCHEMA__.service_city_delivery_policies,
    __SCHEMA__.stores,
    __SCHEMA__.store_operational_availability, __SCHEMA__.store_operational_limits,
    __SCHEMA__.store_registration_policies, __SCHEMA__.customer_carts,
    __SCHEMA__.customer_addresses, __SCHEMA__.captain_standing, __SCHEMA__.captain_interest
TO bthwani_dsh_runtime;

-- Row locks require UPDATE on at least one column.
GRANT UPDATE (active) ON __SCHEMA__.service_cities, __SCHEMA__.verticals TO bthwani_dsh_runtime;
GRANT UPDATE (sellable) ON __SCHEMA__.variants TO bthwani_dsh_runtime;
GRANT UPDATE (name,active) ON __SCHEMA__.products TO bthwani_dsh_runtime;
GRANT UPDATE (published,available,price_yer,stock_units,draft_version) ON __SCHEMA__.offers TO bthwani_dsh_runtime;
GRANT UPDATE (version) ON __SCHEMA__.store_registration_terms TO bthwani_dsh_runtime;
GRANT UPDATE (display_name, department, job_title, profile_version) ON __SCHEMA__.employees TO bthwani_dsh_runtime;

GRANT UPDATE (name,active,version) ON __SCHEMA__.catalog_categories TO bthwani_dsh_runtime;

-- Only replaceable relationship collections may be deleted.
GRANT DELETE ON __SCHEMA__.customer_favorite_stores, __SCHEMA__.customer_cart_lines,
    __SCHEMA__.store_operational_weekly_hours TO bthwani_dsh_runtime;

-- Explicit grants above define the serving inventory. A missing named relation
-- fails its GRANT, and an unexpected readable relation must not be provisioned.
DO $coverage$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = '__SCHEMA__' AND c.relkind IN ('r', 'p', 'f', 'v', 'm')
            AND NOT pg_catalog.has_table_privilege('bthwani_dsh_runtime', c.oid, 'SELECT')) THEN
        RAISE EXCEPTION 'DSH runtime read grants do not cover the canonical serving relations';
    END IF;
END;
$coverage$;
