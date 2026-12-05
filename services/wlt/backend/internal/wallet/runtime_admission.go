package wallet

import (
	"context"
	"database/sql"
	"errors"
)

// The native database pool and an active transaction use the same catalog
// admission. Transaction callers must use the actual connection of the effect.
type runtimeAdmissionQueryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func VerifyRuntimeAdmission(ctx context.Context, queryer runtimeAdmissionQueryer) error {
	denied := errors.New("WLT requires the isolated runtime principal with restricted read/write privileges and the complete owner baseline")
	if queryer == nil || ctx.Err() != nil {
		return denied
	}
	var safe bool
	if err := queryer.QueryRowContext(ctx, RuntimeAdmissionSQL).Scan(&safe); err != nil || !safe || ctx.Err() != nil {
		return denied
	}
	return nil
}

// The serving and synthetic command principals share one owner catalog
// contract. Their identities and admitted command sets remain distinct.
// The serving role does not depend on installation of sandbox routines.
const ownerAdmissionSQL = `
WITH
  owner_schema AS (
    SELECT oid, nspowner, nspacl FROM pg_catalog.pg_namespace WHERE nspname = 'wlt'
  ),
  owner_objects AS (
    SELECT c.oid, c.relname, c.relkind::text AS kind, c.relowner, c.relacl
    FROM pg_catalog.pg_class c JOIN owner_schema s ON s.oid = c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f','S')
  ),
  required_relations(name, kind, readable) AS (
    VALUES
      ('captain_financial_relationship_events','r',false),
      ('funding_intents','r',false),
      ('wallet_funding_journal','r',false),
      ('wallet_funding_entries','v',false),
      ('wallet_funding_balances','v',false),
      ('captain_personal_funding_balances','v',true),
      ('customer_wallet_balances','v',true),
      ('customer_wallet_availability','v',true),
      ('customer_funding_history','v',true),
      ('captain_funding_history','v',true),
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
      ('wlt.verify_captain_financial_relationship_event()',false),
      ('wlt.verify_captain_provider_intent()',false),
      ('wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint)',false),
      ('wlt.release_order_payment(text,text,text,text)',false),
      ('wlt.available_order_wallet_yer(text)',false),
      ('wlt.valid_actor_id(text)',false),
      ('wlt.valid_agreement_reason(text)',false)
  ),
  principals AS (
    SELECT owner.oid AS owner_id, runtime.oid AS runtime_id, sandbox.oid AS sandbox_id
    FROM pg_catalog.pg_roles owner
    JOIN pg_catalog.pg_roles runtime ON runtime.rolname = 'bthwani_wlt_runtime'
    JOIN pg_catalog.pg_roles sandbox ON sandbox.rolname = 'bthwani_wlt_sandbox'
    WHERE owner.rolname = 'bthwani_wlt_owner'
  ),
  owner_routines AS (
    SELECT p.oid, p.proowner, p.proacl, p.prosecdef, p.proconfig
    FROM pg_catalog.pg_proc p JOIN owner_schema s ON s.oid = p.pronamespace
  ),
  sandbox_commands AS (
    SELECT p.oid FROM owner_routines p WHERE p.oid IN (
      to_regprocedure('wlt.apply_sandbox_wallet_funding(text,text,bigint,bigint,text,text,bigint)'),
      to_regprocedure('wlt.record_sandbox_captain_financial_relationship(text,bigint,text,text,text,text,bigint)'),
      to_regprocedure('wlt.reverse_sandbox_wallet_funding(text,text,text)'),
      to_regprocedure('wlt.read_sandbox_funding_status(text,text,bigint,text,text)')
    )
  ),
  -- Compare ACL rows independently of effective checks. Only the owner can
  -- grant these rights, and an additional recipient or column grant is drift.
  expected_acl(kind, object_id, grantee, privilege_type, grantor, is_grantable) AS (
    SELECT 'schema', s.oid, a.runtime_id, 'USAGE', a.owner_id, false
    FROM owner_schema s CROSS JOIN principals a
    UNION ALL
    SELECT 'schema', s.oid, a.sandbox_id, 'USAGE', a.owner_id, false
    FROM owner_schema s CROSS JOIN principals a WHERE EXISTS (SELECT 1 FROM sandbox_commands)
    UNION ALL
    SELECT 'relation', o.oid, a.runtime_id, 'SELECT', a.owner_id, false
    FROM required_relations r JOIN owner_objects o ON o.relname = r.name AND o.kind = r.kind
    CROSS JOIN principals a WHERE r.readable
    UNION ALL
    SELECT 'routine', p.oid, a.runtime_id, 'EXECUTE', a.owner_id, false
    FROM required_commands r JOIN owner_routines p ON p.oid = to_regprocedure(r.signature)
    CROSS JOIN principals a WHERE r.executable
    UNION ALL
    SELECT 'routine', s.oid, a.sandbox_id, 'EXECUTE', a.owner_id, false
    FROM sandbox_commands s CROSS JOIN principals a
  ),
  actual_acl(kind, object_id, grantee, privilege_type, grantor, is_grantable) AS (
    SELECT 'schema', s.oid, x.grantee, x.privilege_type, x.grantor, x.is_grantable
    FROM owner_schema s CROSS JOIN LATERAL aclexplode(COALESCE(s.nspacl, acldefault('n', s.nspowner))) x
    WHERE x.grantee <> s.nspowner
    UNION ALL
    SELECT 'relation', o.oid, x.grantee, x.privilege_type, x.grantor, x.is_grantable
    FROM owner_objects o CROSS JOIN LATERAL aclexplode(COALESCE(o.relacl,
      acldefault(CASE WHEN o.kind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, o.relowner))) x
    WHERE x.grantee <> o.relowner
    UNION ALL
    SELECT 'routine', p.oid, x.grantee, x.privilege_type, x.grantor, x.is_grantable
    FROM owner_routines p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) x
    WHERE x.grantee <> p.proowner
  ),
  acl_drift AS (
    (SELECT * FROM actual_acl EXCEPT SELECT * FROM expected_acl)
    UNION ALL
    (SELECT * FROM expected_acl EXCEPT SELECT * FROM actual_acl)
  ),
  -- Every immutable financial history and reversal guard belongs to the
  -- baseline, not just the funding journal. PostgreSQL deparses both row
  -- predicates identically on the pinned major version.
  required_triggers(relation, name, signature, event_mask, when_clause) AS (
    VALUES
      ('captain_financial_relationship_events','captain_financial_relationship_immutable','wlt.reject_funding_rewrite()',58,NULL::text),
      ('captain_financial_relationship_events','captain_financial_relationship_transition','wlt.verify_captain_financial_relationship_event()',7,NULL),
      ('funding_intents','captain_provider_intent_activation','wlt.verify_captain_provider_intent()',7,' WHEN ((new.relationship_revision IS NOT NULL)) EXECUTE FUNCTION '),
      ('funding_intents','funding_intents_immutable','wlt.reject_funding_rewrite()',58,NULL::text),
      ('wallet_funding_journal','wallet_funding_matches_intent','wlt.verify_funding_intent()',7,' WHEN ((new.reverses_funding_id IS NULL)) EXECUTE FUNCTION '),
      ('wallet_funding_journal','wallet_funding_immutable','wlt.reject_funding_rewrite()',58,NULL::text),
      ('wallet_funding_journal','wallet_funding_reversal_matches_original','wlt.verify_funding_reversal()',7,' WHEN ((new.reverses_funding_id IS NOT NULL)) EXECUTE FUNCTION '),
      ('wallet_funding_journal','wallet_funding_reservation_guard','wlt.guard_reserved_funding_reversal()',7,' WHEN ((new.reverses_funding_id IS NOT NULL)) EXECUTE FUNCTION '),
      ('store_commercial_agreement_proposals','commercial_proposal_immutable','wlt.reject_commercial_proposal_rewrite()',58,NULL),
      ('store_commercial_agreement_decisions','commercial_decision_immutable','wlt.reject_commercial_proposal_rewrite()',58,NULL),
      ('order_payment_allocations','order_payment_allocations_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('order_payment_releases','order_payment_releases_immutable','wlt.reject_funding_rewrite()',58,NULL)
  ),
  -- All durable table constraints are required, not just those with
  -- explicitly authored names. Key admission also checks the actual columns,
  -- referenced identity and supporting immediate, valid unique index.
  required_checks(relation, names) AS (
    VALUES
      ('captain_financial_relationship_events', ARRAY[
        'captain_financial_relationship_events_action_check','captain_financial_relationship_events_actor_id_check',
        'captain_financial_relationship_events_check','captain_financial_relationship_events_check1',
        'captain_financial_relationship_event_dsh_standing_version_check','captain_financial_relationship_events_operation_id_check',
        'captain_financial_relationship_events_performed_by_check','captain_financial_relationship_events_revision_check',
        'captain_financial_relationship_events_terms_digest_check']),
      ('funding_intents', ARRAY[
        'funding_intent_actor_domain','funding_intent_recorded_at_domain','funding_intent_relationship_scope','funding_intents_amount_yer_check',
        'funding_intents_currency_check','funding_intents_evidence_kind_check','funding_intents_intent_id_check',
        'funding_intents_provider_id_check','funding_intents_provider_reference_check','funding_intents_purpose_check']),
      ('wallet_funding_journal', ARRAY[
        'wallet_funding_actor_domain','wallet_funding_role_domain','wallet_funding_fee_domain','wallet_funding_journal_amount_yer_check',
        'wallet_funding_journal_currency_check','wallet_funding_journal_funding_id_check',
        'wallet_funding_journal_provider_id_check','wallet_funding_journal_provider_reference_check',
        'wallet_funding_posted_at_domain','wallet_funding_reversal_provider']),
      ('store_commercial_agreement_proposals', ARRAY[
        'commercial_proposal_actor_domain','commercial_proposal_effective_at_domain','commercial_proposal_reason_domain',
        'store_commercial_agreement_proposals_check','store_commercial_agreement_proposals_collector_check',
        'store_commercial_agreement_proposals_currency_check','store_commercial_agreement_proposals_fee_model_check',
        'store_commercial_agreement_proposals_fulfillment_modes_check','store_commercial_agreement_proposals_operation_id_check',
        'store_commercial_agreement_proposals_store_id_check','store_commercial_agreement_proposals_store_relation_check',
        'store_commercial_agreement_proposals_version_check']),
      ('store_commercial_agreement_decisions', ARRAY[
        'commercial_decision_actor_domain','commercial_decision_reason_domain',
        'store_commercial_agreement_decisions_decision_check','store_commercial_agreement_decisions_operation_id_check']),
      ('order_payment_allocations', ARRAY[
        'order_payment_actor_domain','order_payment_allocations_check','order_payment_allocations_check1',
        'order_payment_allocations_checkout_id_check','order_payment_allocations_currency_check',
        'order_payment_allocations_method_check','order_payment_allocations_quote_digest_check',
        'order_payment_allocations_store_id_check','order_payment_allocations_total_yer_check']),
      ('order_payment_releases', ARRAY[
        'order_payment_releases_operation_id_check','order_payment_releases_reason_check'])
  ),
  required_not_null(relation, column_names) AS (
    VALUES
      ('captain_financial_relationship_events', ARRAY['actor_id','revision','operation_id','action','terms_digest','performed_by','recorded_at']),
      ('funding_intents', ARRAY['intent_id','actor_id','purpose','evidence_kind','provider_id','provider_reference','amount_yer','currency','recorded_at']),
      ('wallet_funding_journal', ARRAY['funding_id','actor_id','beneficiary_role','provider_id','provider_reference','amount_yer','provider_fee_yer','currency','posted_at']),
      ('store_commercial_agreement_proposals', ARRAY['store_id','version','operation_id','store_relation','fee_model','collector','currency','fulfillment_modes','proposed_effective_at','proposed_by_actor','change_reason','recorded_at']),
      ('store_commercial_agreement_decisions', ARRAY['store_id','version','operation_id','decision','stage','actor_id','reason','recorded_at']),
      ('order_payment_allocations', ARRAY['checkout_id','actor_id','store_id','quote_digest','method','total_yer','wallet_yer','currency','recorded_at']),
      ('order_payment_releases', ARRAY['checkout_id','operation_id','reason','recorded_at'])
  ),
  required_keys(relation, name, kind, column_names, referenced_relation, referenced_columns) AS (
    VALUES
      ('captain_financial_relationship_events','captain_financial_relationship_events_pkey','p',ARRAY['actor_id','revision'],NULL::text,NULL::text[]),
      ('captain_financial_relationship_events','captain_financial_relationship_events_operation_id_key','u',ARRAY['operation_id'],NULL,NULL),
      ('funding_intents','funding_intent_relationship_fk','f',ARRAY['actor_id','relationship_revision'],'captain_financial_relationship_events',ARRAY['actor_id','revision']),
      ('funding_intents','funding_intents_pkey','p',ARRAY['intent_id'],NULL::text,NULL::text[]),
      ('funding_intents','funding_intents_provider_id_provider_reference_key','u',ARRAY['provider_id','provider_reference'],NULL,NULL),
      ('wallet_funding_journal','wallet_funding_journal_pkey','p',ARRAY['funding_id'],NULL::text,NULL::text[]),
      ('wallet_funding_journal','wallet_funding_journal_provider_id_provider_reference_key','u',ARRAY['provider_id','provider_reference'],NULL,NULL),
      ('wallet_funding_journal','wallet_funding_journal_reverses_funding_id_key','u',ARRAY['reverses_funding_id'],NULL,NULL),
      ('wallet_funding_journal','wallet_funding_journal_reverses_funding_id_fkey','f',ARRAY['reverses_funding_id'],'wallet_funding_journal',ARRAY['funding_id']),
      ('store_commercial_agreement_proposals','store_commercial_agreement_proposals_pkey','p',ARRAY['store_id','version'],NULL,NULL),
      ('store_commercial_agreement_proposals','store_commercial_agreement_proposals_operation_id_key','u',ARRAY['operation_id'],NULL,NULL),
      ('store_commercial_agreement_decisions','store_commercial_agreement_decisions_pkey','p',ARRAY['store_id','version','stage'],NULL,NULL),
      ('store_commercial_agreement_decisions','store_commercial_agreement_decisions_operation_id_key','u',ARRAY['operation_id'],NULL,NULL),
      ('store_commercial_agreement_decisions','store_commercial_agreement_decisions_store_id_version_fkey','f',ARRAY['store_id','version'],'store_commercial_agreement_proposals',ARRAY['store_id','version']),
      ('order_payment_allocations','order_payment_allocations_pkey','p',ARRAY['checkout_id'],NULL,NULL),
      ('order_payment_releases','order_payment_releases_pkey','p',ARRAY['checkout_id'],NULL,NULL),
      ('order_payment_releases','order_payment_releases_operation_id_key','u',ARRAY['operation_id'],NULL,NULL),
      ('order_payment_releases','order_payment_releases_checkout_id_fkey','f',ARRAY['checkout_id'],'order_payment_allocations',ARRAY['checkout_id'])
  )
SELECT
  current_database() = 'bthwani_wlt_dev'
  AND session_user = current_user
  AND current_setting('session_replication_role') = 'origin'
  AND NOT has_parameter_privilege('session_replication_role', 'SET')
  AND NOT pg_is_in_recovery()
  AND principal.rolcanlogin
  AND NOT (principal.rolsuper OR principal.rolcreaterole OR principal.rolcreatedb OR principal.rolreplication OR principal.rolbypassrls)
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_auth_members m
    WHERE m.member IN (a.runtime_id, a.sandbox_id) OR m.roleid IN (a.runtime_id, a.sandbox_id)
  )
  -- CREATE revocation cannot revoke ownership of objects already created.
  -- pg_shdepend is cluster-wide and includes objects outside the WLT schema.
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_shdepend d
    WHERE d.refclassid = pg_catalog.to_regclass('pg_catalog.pg_authid')
      AND d.refobjid IN (a.runtime_id, a.sandbox_id) AND d.deptype = 'o'
  )
  AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_database d
    WHERE d.datname = current_database() AND d.datdba = a.owner_id
      AND EXISTS (
        SELECT 1 FROM aclexplode(d.datacl) x
        WHERE x.grantee = a.runtime_id AND x.grantor = a.owner_id
          AND x.privilege_type = 'CONNECT' AND NOT x.is_grantable
      )
      AND NOT EXISTS (
        SELECT 1 FROM aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) x
        WHERE x.grantee <> a.owner_id AND NOT (
          x.grantee IN (a.runtime_id, a.sandbox_id) AND x.grantor = a.owner_id
          AND x.privilege_type = 'CONNECT' AND NOT x.is_grantable
        )
      )
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_database d
    WHERE d.datname IN ('bthwani_identity_dev', 'bthwani_dsh_dev')
      AND (has_database_privilege(a.runtime_id, d.oid, 'CONNECT') OR has_database_privilege(a.sandbox_id, d.oid, 'CONNECT'))
  )
  AND has_database_privilege(current_database(), 'CONNECT')
  AND NOT has_database_privilege(current_database(), 'CREATE,TEMP,CONNECT WITH GRANT OPTION')
  AND EXISTS (SELECT 1 FROM owner_schema WHERE pg_get_userbyid(nspowner)='bthwani_wlt_owner')
  AND has_schema_privilege('wlt', 'USAGE')
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE has_schema_privilege(oid,'CREATE'))
  AND NOT has_schema_privilege('wlt','USAGE WITH GRANT OPTION')
  AND NOT EXISTS (SELECT 1 FROM acl_drift)
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_attribute col JOIN owner_objects o ON o.oid = col.attrelid
    CROSS JOIN LATERAL aclexplode(col.attacl) x
    WHERE col.attnum > 0 AND NOT col.attisdropped AND x.grantee <> a.owner_id
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL aclexplode(d.defaclacl) x
    WHERE d.defaclrole = a.owner_id AND (d.defaclnamespace = 0 OR d.defaclnamespace = (SELECT oid FROM owner_schema))
      AND x.grantee <> a.owner_id
  )
  AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_default_acl d
    WHERE d.defaclrole = a.owner_id AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f'
  )
  AND NOT EXISTS (
    SELECT 1 FROM required_relations r LEFT JOIN owner_objects o ON o.relname=r.name AND o.kind=r.kind
    WHERE o.oid IS NULL OR (r.readable AND NOT has_table_privilege(a.runtime_id,o.oid,'SELECT'))
  )
  AND NOT EXISTS (
    SELECT 1 FROM required_commands r LEFT JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure(r.signature)
    WHERE p.oid IS NULL OR (r.executable AND (
      NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR NOT has_function_privilege(a.runtime_id,p.oid,'EXECUTE')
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
    SELECT 1 FROM required_checks r CROSS JOIN LATERAL unnest(r.names) required(name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c JOIN owner_objects o ON o.oid=c.conrelid
      WHERE o.relname=r.relation AND o.kind='r'
        AND c.conname=required.name AND c.contype='c' AND c.conenforced AND c.convalidated
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM required_not_null r CROSS JOIN LATERAL unnest(r.column_names) required(name)
    WHERE NOT EXISTS (
      SELECT 1 FROM owner_objects o
      JOIN pg_catalog.pg_attribute a ON a.attrelid=o.oid
      JOIN pg_catalog.pg_constraint c ON c.conrelid=o.oid AND c.conkey=ARRAY[a.attnum]
      WHERE o.relname=r.relation AND o.kind='r' AND a.attname=required.name
        AND a.attnum>0 AND NOT a.attisdropped AND a.attnotnull
        AND c.contype='n' AND c.conenforced AND c.convalidated
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM required_keys r
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
      JOIN owner_objects o ON o.oid=c.conrelid
      JOIN pg_catalog.pg_index i ON i.indexrelid=c.conindid
      WHERE o.relname=r.relation AND o.kind='r' AND c.conname=r.name
        AND c.contype::text=r.kind AND c.conenforced AND c.convalidated
        AND NOT c.condeferrable AND NOT c.condeferred AND NOT c.conperiod
        AND ARRAY(
          SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY k(attnum,position)
          JOIN pg_catalog.pg_attribute a ON a.attrelid=o.oid AND a.attnum=k.attnum
          WHERE NOT a.attisdropped ORDER BY k.position
        )=r.column_names
        AND i.indisunique AND i.indimmediate AND i.indisvalid AND i.indisready AND i.indislive
        AND NOT i.indnullsnotdistinct AND i.indpred IS NULL AND i.indexprs IS NULL
        AND i.indrelid=CASE WHEN r.kind='f' THEN c.confrelid ELSE c.conrelid END
        AND i.indnkeyatts=cardinality(CASE WHEN r.kind='f' THEN c.confkey ELSE c.conkey END)
        AND ARRAY(SELECT unnest(i.indkey::smallint[]))=CASE WHEN r.kind='f' THEN c.confkey ELSE c.conkey END
        AND (r.kind<>'p' OR i.indisprimary)
        AND (r.kind<>'f' OR (
          EXISTS (SELECT 1 FROM owner_objects target WHERE target.oid=c.confrelid
            AND target.kind='r' AND target.relname=r.referenced_relation)
          AND ARRAY(
            SELECT a.attname::text FROM unnest(c.confkey) WITH ORDINALITY k(attnum,position)
            JOIN pg_catalog.pg_attribute a ON a.attrelid=c.confrelid AND a.attnum=k.attnum
            WHERE NOT a.attisdropped ORDER BY k.position
          )=r.referenced_columns
          AND c.confupdtype='a' AND c.confdeltype='a' AND c.confmatchtype='s'
          AND (SELECT count(*) FROM pg_catalog.pg_trigger t WHERE t.tgconstraint=c.oid
            AND t.tgisinternal AND t.tgenabled IN ('O','A'))=4
        ))
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c JOIN owner_objects o ON o.oid = c.conrelid
    WHERE NOT c.conenforced OR NOT c.convalidated
  )
  AND NOT EXISTS (
    SELECT 1 FROM owner_objects o LEFT JOIN required_relations r ON r.name=o.relname AND r.kind=o.kind
    WHERE pg_get_userbyid(o.relowner)<>'bthwani_wlt_owner'
       OR CASE WHEN o.kind='S' THEN
           has_sequence_privilege(a.runtime_id,o.oid,'USAGE,SELECT,UPDATE')
           OR has_sequence_privilege(a.sandbox_id,o.oid,'USAGE,SELECT,UPDATE')
         ELSE has_table_privilege(a.runtime_id,o.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN,SELECT WITH GRANT OPTION')
           OR has_any_column_privilege(a.runtime_id,o.oid,'INSERT,UPDATE,REFERENCES,SELECT WITH GRANT OPTION')
           OR (NOT COALESCE(r.readable,false) AND has_any_column_privilege(a.runtime_id,o.oid,'SELECT'))
           OR has_table_privilege(a.sandbox_id,o.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
           OR has_any_column_privilege(a.sandbox_id,o.oid,'SELECT,INSERT,UPDATE,REFERENCES')
         END
  )
  AND NOT EXISTS (
    SELECT 1 FROM owner_routines p
    WHERE p.proowner <> a.owner_id
       OR (p.prosecdef AND (
         p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
         OR NOT (EXISTS (SELECT 1 FROM required_commands r WHERE r.executable AND to_regprocedure(r.signature)=p.oid)
           OR EXISTS (SELECT 1 FROM sandbox_commands s WHERE s.oid=p.oid))
       ))
       OR has_function_privilege(a.runtime_id,p.oid,'EXECUTE WITH GRANT OPTION')
       OR (has_function_privilege(a.runtime_id,p.oid,'EXECUTE') AND NOT EXISTS (
         SELECT 1 FROM required_commands r WHERE r.executable AND to_regprocedure(r.signature)=p.oid
       ))
       OR has_function_privilege(a.sandbox_id,p.oid,'EXECUTE WITH GRANT OPTION')
       OR (has_function_privilege(a.sandbox_id,p.oid,'EXECUTE') AND NOT EXISTS (
         SELECT 1 FROM sandbox_commands s WHERE s.oid=p.oid
       ))
  )
  AND NOT EXISTS (
    SELECT 1 FROM sandbox_commands s JOIN owner_routines p ON p.oid=s.oid
    WHERE NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR NOT has_function_privilege(a.sandbox_id,p.oid,'EXECUTE')
  )
FROM pg_catalog.pg_roles principal
CROSS JOIN principals a
WHERE principal.rolname=current_user
`

// RuntimeAdmissionSQL is used at serving startup, readiness and every
// financial read/write transaction boundary. The role cannot inherit or own objects.
const RuntimeAdmissionSQL = ownerAdmissionSQL + `
  AND principal.rolname='bthwani_wlt_runtime' AND NOT principal.rolinherit
`

// Sandbox admission uses the same immutable journal and exact ACL inventory.
// All isolated commands must exist; the serving role never executes them.
const sandboxAdmissionSQL = ownerAdmissionSQL + `
  AND principal.rolname='bthwani_wlt_sandbox'
  AND (SELECT count(*) FROM sandbox_commands)=4
`
