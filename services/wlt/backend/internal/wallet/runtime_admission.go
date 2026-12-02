package wallet

// Core schema and effective privileges are independent admission invariants.
// Only admitted agreement commands are executable; sandbox privileges are never
// exempt from the catalog scan. Journal integrity is required without sandbox.
const RuntimeAdmissionSQL = `
WITH
  owner_schema AS (
    SELECT oid, nspowner FROM pg_catalog.pg_namespace WHERE nspname = 'wlt'
  ),
  owner_objects AS (
    SELECT c.oid, c.relname, c.relkind::text AS kind, c.relowner
    FROM pg_catalog.pg_class c JOIN owner_schema s ON s.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f','S')
  ),
  required_relations(name, kind, readable) AS (
    VALUES
      ('customer_funding_journal','r',false),
      ('customer_funding_entries','v',false),
      ('customer_wallet_balances','v',true),
      ('customer_wallet_availability','v',true),
      ('customer_funding_history','v',true),
      ('store_commercial_agreement_proposals','r',false),
      ('store_commercial_agreement_decisions','r',false),
      ('commercial_agreement_review_states','v',false),
      ('latest_commercial_agreement_reviews','v',true),
      ('customer_order_payment_readback','v',true),
      ('order_payment_allocations','r',false),
      ('order_payment_releases','r',false)
  ),
  required_commands(signature, executable) AS (
    VALUES
      ('wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)',true),
      ('wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)',true),
      ('wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint)',false),
      ('wlt.release_order_payment(text,text,text,text)',false),
      ('wlt.available_order_wallet_yer(text)',false),
      ('wlt.valid_actor_id(text)',false),
      ('wlt.valid_agreement_reason(text)',false)
  ),
  -- Every immutable financial history and reversal guard belongs to the
  -- baseline, not just the funding journal. PostgreSQL deparses both row
  -- predicates identically on the pinned major version.
  required_triggers(relation, name, signature, event_mask, when_clause) AS (
    VALUES
      ('customer_funding_journal','customer_funding_immutable','wlt.reject_funding_rewrite()',58,NULL::text),
      ('customer_funding_journal','customer_funding_reversal_matches_original','wlt.verify_funding_reversal()',7,' WHEN ((new.reverses_funding_id IS NOT NULL)) EXECUTE FUNCTION '),
      ('customer_funding_journal','customer_funding_reservation_guard','wlt.guard_reserved_funding_reversal()',7,' WHEN ((new.reverses_funding_id IS NOT NULL)) EXECUTE FUNCTION '),
      ('store_commercial_agreement_proposals','commercial_proposal_immutable','wlt.reject_commercial_proposal_rewrite()',58,NULL),
      ('store_commercial_agreement_decisions','commercial_decision_immutable','wlt.reject_commercial_proposal_rewrite()',58,NULL),
      ('order_payment_allocations','order_payment_allocations_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('order_payment_releases','order_payment_releases_immutable','wlt.reject_funding_rewrite()',58,NULL)
  ),
  required_owner_checks(relation, name) AS (
    VALUES
      ('customer_funding_journal','customer_funding_reversal_provider'),
      ('customer_funding_journal','customer_funding_posted_at_domain'),
      ('customer_funding_journal','customer_funding_actor_domain'),
      ('store_commercial_agreement_proposals','commercial_proposal_actor_domain'),
      ('store_commercial_agreement_proposals','commercial_proposal_effective_at_domain'),
      ('store_commercial_agreement_proposals','commercial_proposal_reason_domain'),
      ('store_commercial_agreement_decisions','commercial_decision_actor_domain'),
      ('store_commercial_agreement_decisions','commercial_decision_reason_domain'),
      ('order_payment_allocations','order_payment_actor_domain')
  )
SELECT
  current_database() = 'bthwani_wlt_dev'
  AND session_user = current_user
  AND runtime_role.rolcanlogin
  AND NOT (runtime_role.rolsuper OR runtime_role.rolcreaterole OR runtime_role.rolcreatedb OR runtime_role.rolreplication OR runtime_role.rolbypassrls OR runtime_role.rolinherit)
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = runtime_role.oid OR roleid = runtime_role.oid)
  AND EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname=current_database() AND pg_get_userbyid(datdba)='bthwani_wlt_owner')
  AND has_database_privilege(current_database(), 'CONNECT')
  AND NOT has_database_privilege(current_database(), 'CREATE,TEMP,CONNECT WITH GRANT OPTION')
  AND EXISTS (SELECT 1 FROM owner_schema WHERE pg_get_userbyid(nspowner)='bthwani_wlt_owner')
  AND has_schema_privilege('wlt', 'USAGE')
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE has_schema_privilege(oid,'CREATE'))
  AND NOT has_schema_privilege('wlt','USAGE WITH GRANT OPTION')
  AND NOT EXISTS (
    SELECT 1 FROM required_relations r LEFT JOIN owner_objects o ON o.relname=r.name AND o.kind=r.kind
    WHERE o.oid IS NULL OR (r.readable AND NOT has_table_privilege(o.oid,'SELECT'))
  )
  AND NOT EXISTS (
    SELECT 1 FROM required_commands r LEFT JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure(r.signature)
    WHERE p.oid IS NULL OR (r.executable AND (
      NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog']
      OR NOT has_function_privilege(p.oid,'EXECUTE')
    ))
  )
  AND NOT EXISTS (
    SELECT 1 FROM required_triggers r
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger t JOIN owner_objects o ON o.oid=t.tgrelid
      WHERE o.relname=r.relation AND o.kind='r'
        AND t.tgname=r.name AND t.tgfoid=to_regprocedure(r.signature)
        AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND t.tgtype=r.event_mask
        AND t.tgconstraint=0 AND t.tgnargs=0 AND t.tgattr=''::int2vector
        AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
        AND CASE WHEN r.when_clause IS NULL THEN t.tgqual IS NULL
          ELSE t.tgqual IS NOT NULL AND strpos(pg_get_triggerdef(t.oid,false),r.when_clause)>0 END
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM required_owner_checks r
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c JOIN owner_objects o ON o.oid=c.conrelid
      WHERE o.relname=r.relation AND o.kind='r'
        AND c.conname=r.name AND c.contype='c' AND c.conenforced AND c.convalidated
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM owner_objects o LEFT JOIN required_relations r ON r.name=o.relname AND r.kind=o.kind
    WHERE pg_get_userbyid(o.relowner)<>'bthwani_wlt_owner'
       OR CASE WHEN o.kind='S' THEN has_sequence_privilege(o.oid,'USAGE,SELECT,UPDATE')
         ELSE has_table_privilege(o.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION')
           OR has_any_column_privilege(o.oid,'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
           OR (NOT COALESCE(r.readable,false) AND has_any_column_privilege(o.oid,'SELECT'))
         END
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p JOIN owner_schema s ON s.oid=p.pronamespace
    WHERE pg_get_userbyid(p.proowner)<>'bthwani_wlt_owner'
       OR has_function_privilege(p.oid,'EXECUTE WITH GRANT OPTION')
       OR (has_function_privilege(p.oid,'EXECUTE') AND NOT EXISTS (
         SELECT 1 FROM required_commands r WHERE r.executable AND to_regprocedure(r.signature)=p.oid
       ))
  )
FROM pg_catalog.pg_roles runtime_role
WHERE runtime_role.rolname=current_user AND runtime_role.rolname='bthwani_wlt_runtime'
`
