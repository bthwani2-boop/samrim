package wallet

import (
	"context"
	"database/sql"
	"errors"
)

// The only database catalog admission boundary. A fixed transaction-local
// search path is established before parsing any unqualified catalog SQL.
// Refuse a pre-existing temporary namespace; never change the pooled session.
const bindDatabaseCatalogSQL = "SELECT pg_catalog.set_config('search_path','pg_catalog,pg_temp',true), pg_catalog.pg_my_temp_schema()"

var errDatabaseAdmission = errors.New("WLT database role is not admitted: restricted owner baseline required")

func verifyDatabaseAdmission(ctx context.Context, tx *sql.Tx, statement string) error {
	if tx == nil || ctx.Err() != nil {
		return errDatabaseAdmission
	}
	var path string
	var temporarySchema int64
	if err := tx.QueryRowContext(ctx, bindDatabaseCatalogSQL).Scan(&path, &temporarySchema); err != nil ||
		path != "pg_catalog,pg_temp" || temporarySchema != 0 || ctx.Err() != nil {
		return errDatabaseAdmission
	}
	var safe bool
	if err := tx.QueryRowContext(ctx, statement).Scan(&safe); err != nil || !safe || ctx.Err() != nil {
		return errDatabaseAdmission
	}
	return nil
}

// Opening a financial transaction also admits its connection. No caller can
// dispatch a projection, serialization lock or command before this boundary.
// The caller owns the admitted transaction and must recheck after blocking
// operations and before publishing an effect, as required by its lifecycle.
func beginAdmittedDatabaseTransaction(ctx context.Context, db *sql.DB, readOnly bool, statement string) (*sql.Tx, error) {
	if db == nil || ctx.Err() != nil {
		return nil, errDatabaseAdmission
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted, ReadOnly: readOnly})
	if err != nil {
		return nil, err
	}
	if err := verifyDatabaseAdmission(ctx, tx, statement); err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

// Startup and readiness have no enclosing business transaction. Use the
// same transaction-local boundary as financial reads and commands.
func VerifyRuntimeAdmission(ctx context.Context, db *sql.DB) error {
	tx, err := beginAdmittedDatabaseTransaction(ctx, db, true, RuntimeAdmissionSQL)
	if err != nil {
		return errDatabaseAdmission
	}
	defer tx.Rollback()
	if err := tx.Commit(); err != nil || ctx.Err() != nil {
		return errDatabaseAdmission
	}
	return nil
}

// Native PostgreSQL 18 deparse fingerprints are derived evidence, not authored
// financial policy. Rederive from the fresh owner baseline after an intentional
// schema change. Noncanonical deparse settings fail closed.
const ownerTableCatalogFingerprint = "42c41f5b2ade426ba9d24679f705d9a89efc4d960134ac2733b1138795e9b27f"

// The serving and synthetic command principals share one owner catalog
// contract. Their identities and admitted command sets remain distinct.
// The serving role does not depend on installation of sandbox routines.
const ownerAdmissionSQL = `
WITH
  application_schemas AS (
    SELECT oid,nspname,nspowner,nspacl FROM pg_catalog.pg_namespace
    WHERE NOT starts_with(nspname,'pg_') AND nspname<>'information_schema'
  ),
  owner_schema AS (
    SELECT oid,nspowner,nspacl FROM application_schemas WHERE nspname='wlt'
  ),
  application_objects AS (
    SELECT c.oid,c.relnamespace,c.relname,c.relkind::text AS kind,c.relowner,c.relacl
    FROM pg_catalog.pg_class c JOIN application_schemas s ON s.oid=c.relnamespace
    WHERE c.relkind IN ('r','p','v','m','f','S')
  ),
  owner_objects AS (
    SELECT o.* FROM application_objects o JOIN owner_schema s ON s.oid=o.relnamespace
  ),
  required_relations(name, kind, readable, fingerprint) AS (
    VALUES
      ('captain_financial_relationship_events','r',false,NULL::text),
      ('funding_intents','r',false,NULL::text),
      ('wallet_funding_journal','r',false,NULL::text),
      ('wallet_ledger_postings','r',false,NULL::text),
      ('customer_wallet_holds','r',false,NULL::text),
      ('customer_wallet_hold_resolutions','r',false,NULL::text),
      ('wallet_funding_entries','v',false,'fe88f8dabce757749405f286252eeae0498fab8a760cc3514b5fae9e12b54b0d'),
      ('wallet_ledger_entries','v',false,'0846c82c5699b00c90b8598c6a602984fe3dec1d2dbb3bb62a5fef82e3d955a6'),
      ('wallet_funding_balances','v',false,'de86e953c95596602ae4317de9e0a513a459ddcc1a310dae46ab7fb84503dc5d'),
      ('captain_personal_funding_balances','v',true,'62b8ea670efe0ae71df11768c57d6b784a4f3204176eeaf38b2fd58a82ffa4c7'),
      ('customer_wallet_balances','v',true,'6353bd41668aa64c54f1ed72e5254a0a2b9a35060a6a3d3dbcd17117e34833d8'),
      ('customer_wallet_availability','v',true,'ae495c4671881d7ffad4641f4dbcea0a7bac580d15db40a902f7e208f33b01dd'),
      ('customer_funding_history','v',true,'4825c705d74559d56d758d93038e5f34953fd9bd5fd78f6c44930360da2fb5e6'),
      ('captain_funding_history','v',true,'2ea81e1a4f8f816f16e86952a08acc0922efd813cdf92aaf27f4838b07eb9db6'),
      ('store_commercial_agreement_proposals','r',false,NULL::text),
      ('store_commercial_agreement_decisions','r',false,NULL::text),
      ('commercial_agreement_review_states','v',false,'59a8928a03e3351bc6588edd9b7741a917b79c6ae6a265cc482961698d4c244c'),
      ('latest_commercial_agreement_reviews','v',true,'0229247011a88ccf2b6687942f330a2844d335107655d2d93e5faf437222979d'),
      ('customer_order_payment_readback','v',true,'a006eff0400372cd76c25e0e7e4abcf7a2f76ff5575b05f408f49a258ee4793f'),
      ('order_payment_allocations','r',false,NULL::text),
      ('order_payment_releases','r',false,NULL::text),
      ('captain_cod_holds','r',false,NULL::text),
      ('captain_cod_releases','r',false,NULL::text),
      ('captain_cod_collections','r',false,NULL::text),
      ('captain_cod_coverage','v',true,'5fdd3934b92fd8fc0beb561e376dc5bd1a51d3e8696f9046a4c9b1cbe11cb384'),
      ('captain_cod_hold_readback','v',true,'0fa5fea2c2e977205998226ab4951d8ed899767086c938deb8e101fc8b66ce65'),
      ('store_commission_receivables','r',false,NULL::text),
      ('store_commission_remittances','r',false,NULL::text),
      ('store_commission_receivable_balances','v',true,'f4a186a1911ad3a5ed9073c74dee5d7681c34db8957935714cedfa9cfcc636a5'),
      ('beneficiary_destinations','r',false,NULL::text),
      ('settlement_intakes','r',false,NULL::text),
      ('current_beneficiary_destinations','v',true,'ddaf3d040be221a7a516d2cbb7418e31efa4a6929b833b74e4647d65decc5e0c'),
      ('latest_settlement_intakes','v',true,'dea91fb543aaefd74d685ed6c39a981f4296a6b2cb69c5daf31743c4d088c0a9'),
      ('customer_manual_withdrawal_events','r',false,NULL::text),
      ('customer_manual_withdrawal_reconciliations','r',false,NULL::text),
      ('order_refund_compensations','r',false,NULL::text),
      ('customer_manual_withdrawal_status','v',true,'fbe1aeb4ce1d3234a283a7cd4ab85fc95712947af6e28445cc00f02c69616d31'),
      ('order_refund_compensation_readback','v',true,'4d0119847dd732d758a8797a828481414fcb6de9e3afec41e8bc17316b90f699')
  ),
  -- Native definition fingerprints are derived from the pinned PostgreSQL
  -- owner baseline; this is the sole routine identity and grant inventory.
  routine_contract(signature, executable, sandbox, fingerprint) AS (
    VALUES
      ('wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint)',false,false,'991294d4a1c0beb7c664dd11ae90e0f69a7cbedd5ea6565b9ca01f73d58928d6'),
      ('wlt.append_commercial_agreement_proposal(text,bigint,text,text,text,text,integer,bigint,integer,text[],timestamptz,text,text)',true,false,'ebf3ecde6fa8073449f5e1cd588caa6bbb6b87258ff160861ef0dc40a7217df9'),
      ('wlt.available_captain_cod_cover_yer(text)',false,false,'e4fb7c9d103d3d27a6932079788c94b7313d10fe107934379c5c6dc87edc21bc'),
      ('wlt.available_customer_wallet_yer(text)',false,false,'5370ea3ea2e5bc293f679df8952bc18a389b8cc1cb4e0c59ec653f8f7f197405'),
      ('wlt.available_order_wallet_yer(text)',false,false,'6e115ac2803968baedcc0a023ed27d988b700c962bed48fa82bb77597cac5b30'),
      ('wlt.current_captain_financial_relationship(text)',false,false,'41973a82f9bf5c24aae896b3028d8ae2d8a150b543bd6fa4f33ec68582a60067'),
      ('wlt.debit_captain_cod_collection(text,text,text)',false,false,'a31bca41338bc6b028efcf67e0af3602275ad865ba1e37b215ef2439ee83151a'),
      ('wlt.guard_reserved_funding_reversal()',false,false,'9398083bb770d536caa9f7c27cc79f18105112fb15c4041cb62b9fce2eb99ad1'),
      ('wlt.lock_captain_financial_relationship(text)',false,false,'fb53e9dde10957048a5618319c7312af2eb813f56b35808250c5eddcf240d235'),
      ('wlt.lock_wallet_rights(text)',false,false,'67233490265124acce9da5aac994d3ee7fd0a0b2e4e929f0999aa72773e3ad6d'),
      ('wlt.reconcile_customer_manual_withdrawal(text,text,text,bigint,text,text,text,text,text)',true,false,'67fde4a46b662267318447f3a137f6c498a190a24493fd4294063b8f17d912e0'),
      ('wlt.record_beneficiary_destination(text,text,text,text,text,text,text,text,text,text,text)',true,false,'79706b3e0639982ca9f9f982ed1055285eff9ebf670a813c1ff59c759b42a58e'),
      ('wlt.record_commercial_agreement_decision(text,bigint,text,text,text,text,text)',true,false,'df1686fcff1bee96cd21fc8ec7b98589aad0a08231918ede077d25ed48accaee'),
      ('wlt.record_customer_manual_withdrawal_event(text,text,text,text,bigint,text,text,text)',true,false,'30573550b2cdb8a36b3b6b61f79ad337578a4d2ce98eb30e7a28073c3261f449'),
      ('wlt.record_order_refund_compensation(text,text,text,text,bigint,bigint,text,text)',true,false,'2ccda94a8f91c2f9718199ec8ab6a9fbd88d842210f30f199a17a31f4bb5e6e7'),
      ('wlt.record_settlement_intake(text,text,text,text,text,bigint)',true,false,'0cf14a215860a18e9b8b8735823cde2cfd471047e296df9be110d523fbbb02fe'),
      ('wlt.record_store_commission_receivable(text,text,text,text,bigint,bigint,integer)',false,false,'dc82dbc5d0d88bc3d9e5e33a70d2a00667c1ab63efd071aab96e9df9e81b830d'),
      ('wlt.record_store_commission_remittance(text,text,text,text,text,bigint,text,text,text)',true,false,'3c95a6e54d9f80119ce0ac5a3a81a4de95b96b98d107413efa1560ae5840fb6c'),
      ('wlt.reject_commercial_proposal_rewrite()',false,false,'aa3ea790fe618ca4c8a0152c91398f7467e0ff4c80dfdcea0b1c5b4a48f11ef6'),
      ('wlt.reject_funding_rewrite()',false,false,'abb731c10f9d005da7ffbd06b339acf89daef828aca4f4d6c4a8ebb55d6b9e3b'),
      ('wlt.release_captain_cod_hold(text,text,text,text)',false,false,'4d5aad012a3c29bb1024fa792503b940d4d3fb653d328cfd8a1a52eb3e2f1116'),
      ('wlt.release_held_customer_manual_withdrawal(text,text,text,text,text,text)',true,false,'0a2b37d78abe2fc119d9576f931cb32075fe37ba6af20636a3c78dedcad4ddbd'),
      ('wlt.release_order_payment(text,text,text,text)',false,false,'04ea247375c194288fa3cc0495ac1f5adda1aace261965a2d0ddc345439d33db'),
      ('wlt.reserve_captain_cod_coverage(text,text,text,text,bigint,bigint)',false,false,'fbadb77868b9f63297e27c58b65d5af71d5e75aa415a4347d8d6d20aed666242'),
      ('wlt.valid_actor_id(text)',false,false,'ad02dac9c09234f2a54fb09e19d60a795cdf732516dacff6276b9fece038c763'),
      ('wlt.valid_agreement_reason(text)',false,false,'50f891895e95a1630d7b7d74a9def05193cc5c103cd2fdadb7349f4e5f530974'),
      ('wlt.verify_captain_financial_relationship_event()',false,false,'810d995b122bcf4321a53561eff3453b494c23ff663cca8737f2079c9b0e4b5a'),
      ('wlt.verify_captain_provider_intent()',false,false,'43bd3295f7526ed63a1c0447cc8c0444b69c02ab8e27de97ebb24509ac886108'),
      ('wlt.verify_funding_intent()',false,false,'25e3286b622b3468b03fa457b8edbfe7b38e07d28183cacbc9d22bbc46519459'),
      ('wlt.verify_funding_reversal()',false,false,'1041bd5b0da88beb028af28de59f347ef37b970d5ec55b8d105a6f90156708fb'),
      ('wlt.apply_sandbox_wallet_funding(text,text,bigint,bigint,text,text,bigint)',false,true,'c386c72fde4a0ea0459886f3728a27fefeacce91e9e12ee39907b517921db58d'),
      ('wlt.read_sandbox_funding_status(text,text,bigint,text,text)',false,true,'efa067670257b78b7486908f06415fc472d57bc03374523f1ce629c5630efd22'),
      ('wlt.record_sandbox_captain_financial_relationship(text,bigint,text,text,text,text,bigint)',false,true,'2ad0e600905378b55e42a3072e4e939ae66cd0ab5bbb4eb6074cdfbac488602d'),
      ('wlt.reverse_sandbox_wallet_funding(text,text,text)',false,true,'912d2a32640b7972e06be595f02c1f8f941bfbee1c03cc45e3d849f396ad6c5f')
  ),
  required_commands AS (
    SELECT signature, executable FROM routine_contract WHERE NOT sandbox
  ),
  principals AS (
    SELECT owner.oid AS owner_id, runtime.oid AS runtime_id, sandbox.oid AS sandbox_id
    FROM pg_catalog.pg_roles owner
    JOIN pg_catalog.pg_roles runtime ON runtime.rolname = 'bthwani_wlt_runtime'
    JOIN pg_catalog.pg_roles sandbox ON sandbox.rolname = 'bthwani_wlt_sandbox'
    WHERE owner.rolname = 'bthwani_wlt_owner'
  ),
  application_routines AS (
    SELECT p.oid,p.pronamespace,p.proowner,p.proacl,p.prosecdef,p.proconfig
    FROM pg_catalog.pg_proc p JOIN application_schemas s ON s.oid=p.pronamespace
  ),
  owner_routines AS (
    SELECT p.* FROM application_routines p JOIN owner_schema s ON s.oid=p.pronamespace
  ),
  sandbox_commands AS (
    SELECT p.oid FROM routine_contract r JOIN owner_routines p ON p.oid=to_regprocedure(r.signature)
    WHERE r.sandbox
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
  -- Resolve native application ACLs independently of namespace visibility.
  -- Prepared statements may retain resolved objects after USAGE is revoked;
  -- large objects have no namespace at all. Only the existing expected WLT
  -- grants are admitted, regardless of whether an object is currently visible.
  actual_acl(kind, object_id, grantee, privilege_type, grantor, is_grantable) AS (
    SELECT 'schema', s.oid, x.grantee, x.privilege_type, x.grantor, x.is_grantable
    FROM application_schemas s CROSS JOIN LATERAL aclexplode(COALESCE(s.nspacl, acldefault('n',s.nspowner))) x
    WHERE x.grantee<>s.nspowner
    UNION ALL
    SELECT 'relation',o.oid,x.grantee,x.privilege_type,x.grantor,x.is_grantable
    FROM application_objects o CROSS JOIN LATERAL aclexplode(COALESCE(o.relacl,
      acldefault(CASE WHEN o.kind='S' THEN 's'::"char" ELSE 'r'::"char" END,o.relowner))) x
    WHERE x.grantee<>o.relowner
    UNION ALL
    SELECT 'column',o.oid,x.grantee,x.privilege_type,x.grantor,x.is_grantable
    FROM application_objects o JOIN pg_catalog.pg_attribute col ON col.attrelid=o.oid
    CROSS JOIN LATERAL aclexplode(col.attacl) x
    WHERE col.attnum>0 AND NOT col.attisdropped AND x.grantee<>o.relowner
    UNION ALL
    SELECT 'routine',p.oid,x.grantee,x.privilege_type,x.grantor,x.is_grantable
    FROM application_routines p CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) x
    WHERE x.grantee<>p.proowner
    UNION ALL
    SELECT 'large_object',l.oid,x.grantee,x.privilege_type,x.grantor,x.is_grantable
    FROM pg_catalog.pg_largeobject_metadata l
    CROSS JOIN LATERAL aclexplode(COALESCE(l.lomacl,acldefault('L',l.lomowner))) x
    WHERE x.grantee<>l.lomowner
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
      ('wallet_ledger_postings','wallet_ledger_postings_immutable','wlt.reject_funding_rewrite()',58,NULL::text),
      ('customer_wallet_holds','customer_wallet_holds_immutable','wlt.reject_funding_rewrite()',58,NULL::text),
      ('customer_wallet_hold_resolutions','customer_wallet_hold_resolutions_immutable','wlt.reject_funding_rewrite()',58,NULL::text),
      ('store_commercial_agreement_proposals','commercial_proposal_immutable','wlt.reject_commercial_proposal_rewrite()',58,NULL),
      ('store_commercial_agreement_decisions','commercial_decision_immutable','wlt.reject_commercial_proposal_rewrite()',58,NULL),
      ('order_payment_allocations','order_payment_allocations_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('order_payment_releases','order_payment_releases_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('captain_cod_holds','captain_cod_holds_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('captain_cod_releases','captain_cod_releases_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('captain_cod_collections','captain_cod_collections_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('store_commission_receivables','store_commission_receivables_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('store_commission_remittances','store_commission_remittances_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('beneficiary_destinations','beneficiary_destinations_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('settlement_intakes','settlement_intakes_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('customer_manual_withdrawal_events','manual_withdrawal_events_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('customer_manual_withdrawal_reconciliations','manual_withdrawal_reconciliations_immutable','wlt.reject_funding_rewrite()',58,NULL),
      ('order_refund_compensations','order_refund_compensations_immutable','wlt.reject_funding_rewrite()',58,NULL)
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
  -- The database namespace boundary is common to serving and synthetic roles.
  -- Neither may resolve application objects outside the sole owner schema,
  -- including through PUBLIC, or create objects in any schema. PostgreSQL's
  -- native catalog and information schema remain available for admission.
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace n
    CROSS JOIN LATERAL (VALUES (a.runtime_id),(a.sandbox_id)) p(role_id)
    WHERE pg_catalog.has_schema_privilege(p.role_id,n.oid,'CREATE,USAGE WITH GRANT OPTION')
       OR (n.nspname NOT IN ('wlt','pg_catalog','information_schema')
           AND pg_catalog.has_schema_privilege(p.role_id,n.oid,'USAGE'))
  )
  AND NOT EXISTS (SELECT 1 FROM acl_drift)

  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_default_acl d
    CROSS JOIN LATERAL aclexplode(d.defaclacl) x
    WHERE d.defaclrole = a.owner_id AND (d.defaclnamespace = 0 OR d.defaclnamespace IN (SELECT oid FROM application_schemas))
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
  -- A projection identity and SELECT grant do not establish its financial
  -- semantics. Bind all public and internal views to their native definitions
  -- and security options.
  AND NOT EXISTS (
    SELECT 1 FROM owner_objects o
    JOIN pg_catalog.pg_class c ON c.oid=o.oid
    JOIN required_relations r ON r.name=o.relname AND r.kind=o.kind
    WHERE o.kind='v' AND (
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
        pg_catalog.jsonb_build_array(pg_catalog.pg_get_viewdef(c.oid,false),
          COALESCE((SELECT array_agg(x ORDER BY x COLLATE "C") FROM unnest(c.reloptions) x),ARRAY[]::text[]))::text,'UTF8')),'hex')
        IS DISTINCT FROM r.fingerprint
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM required_commands r LEFT JOIN pg_catalog.pg_proc p ON p.oid=to_regprocedure(r.signature)
    WHERE p.oid IS NULL OR (r.executable AND (
      NOT p.prosecdef OR p.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, pg_temp']
      OR NOT has_function_privilege(a.runtime_id,p.oid,'EXECUTE')
    ))
  )
  -- The admitted relations must not acquire independent write, visibility or
  -- inheritance paths. Owner-private objects are permitted only when detached
  -- from the canonical relations.
  AND NOT EXISTS (
    SELECT 1 FROM required_relations r JOIN owner_objects o ON o.relname=r.name AND o.kind=r.kind
    JOIN pg_catalog.pg_class c ON c.oid=o.oid
    WHERE c.relrowsecurity OR c.relforcerowsecurity
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid=o.oid)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhrelid=o.oid OR i.inhparent=o.oid)
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_rewrite w WHERE w.ev_class=o.oid
          AND NOT (o.kind='v' AND w.rulename='_RETURN'))
  )
  -- Require the complete native user-trigger inventory in both directions.
  -- Internally generated referential triggers are admitted only through the
  -- existing baseline foreign-key contract below.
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
    SELECT 1 FROM required_relations r JOIN owner_objects o ON o.relname=r.name AND o.kind=r.kind
    JOIN pg_catalog.pg_trigger t ON t.tgrelid=o.oid
    WHERE CASE WHEN t.tgisinternal THEN NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint c
      JOIN owner_objects origin ON origin.oid=c.conrelid
      JOIN required_relations baseline ON baseline.name=origin.relname AND baseline.kind=origin.kind
      WHERE c.oid=t.tgconstraint AND c.contype='f' AND origin.kind='r'
        AND t.tgrelid IN (c.conrelid,c.confrelid)
    ) ELSE NOT EXISTS (
      SELECT 1 FROM required_triggers baseline WHERE baseline.relation=o.relname AND baseline.name=t.tgname
    ) END
  )

  -- Native definitions, not just the expected names and enabled status.
  AND pg_catalog.current_setting('server_version_num')::integer / 10000 = 18
  AND (
    SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
        o.relname,c.relpersistence,am.amname,c.relreplident,
        (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
          col.attname,pg_catalog.format_type(col.atttypid,col.atttypmod),
          CASE WHEN col.attcollation=0 THEN NULL ELSE col.attcollation::regcollation::text END,
          col.attnotnull,col.attidentity,col.attgenerated,
          pg_catalog.pg_get_expr(d.adbin,d.adrelid,false)
        ) ORDER BY col.attnum)
         FROM pg_catalog.pg_attribute col
         LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=col.attrelid AND d.adnum=col.attnum
         WHERE col.attrelid=o.oid AND col.attnum>0 AND NOT col.attisdropped),
        (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
          -- The precedence-aware deparser canonicalizes the associative
          -- predicate grouping produced by a native dump and restore.
          k.conname,k.contype,pg_catalog.pg_get_constraintdef(k.oid,true),
          k.conenforced,k.convalidated,k.condeferrable,k.condeferred,k.connoinherit,k.conperiod,
          CASE WHEN k.conindid=0 THEN NULL ELSE k.conindid::regclass::text END
        ) ORDER BY k.conname COLLATE "C")
         FROM pg_catalog.pg_constraint k WHERE k.conrelid=o.oid),
        (SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(
          ic.relname,pg_catalog.pg_get_indexdef(i.indexrelid,0,false),
          i.indisunique,i.indisprimary,i.indisexclusion,i.indimmediate,
          i.indisvalid,i.indisready,i.indislive,i.indnullsnotdistinct
        ) ORDER BY ic.relname COLLATE "C")
         FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class ic ON ic.oid=i.indexrelid
         WHERE i.indrelid=o.oid)
      ) ORDER BY o.relname COLLATE "C")::text,'UTF8')),'hex')
    FROM required_relations r JOIN owner_objects o ON o.relname=r.name AND o.kind=r.kind
    JOIN pg_catalog.pg_class c ON c.oid=o.oid
    JOIN pg_catalog.pg_am am ON am.oid=c.relam
    WHERE r.kind='r'
  ) = '` + ownerTableCatalogFingerprint + `'
  AND NOT EXISTS (
    SELECT 1 FROM routine_contract r
    LEFT JOIN owner_routines p ON p.oid=to_regprocedure(r.signature)
    WHERE (p.oid IS NULL AND NOT r.sandbox)
       OR (p.oid IS NOT NULL AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
           pg_catalog.replace(pg_catalog.pg_get_functiondef(p.oid),E'\r\n',E'\n'),'UTF8')),'hex') IS DISTINCT FROM r.fingerprint)
  )
  -- The table fingerprint binds the exact foreign-key definitions and indexes.
  -- Verify that the native referential enforcement triggers are effective.
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint k JOIN owner_objects o ON o.oid=k.conrelid
    JOIN required_relations r ON r.name=o.relname AND r.kind=o.kind
    WHERE k.contype='f' AND (
      SELECT count(*) FROM pg_catalog.pg_trigger t
      WHERE t.tgconstraint=k.oid AND t.tgisinternal AND t.tgenabled IN ('O','A')
    )<>4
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
