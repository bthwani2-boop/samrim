-- Isolated WLT owner baseline for Store-collected commission receivables and
-- verified clearance / remittance / lawful offset (governance/finance.md).
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT Store commission receivables baseline requires isolated owner';
    END IF;
END;
$isolation$;

CREATE TABLE wlt.store_commission_receivables (
    receivable_id text PRIMARY KEY CHECK (receivable_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    order_id text NOT NULL UNIQUE CHECK (order_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    store_id text NOT NULL CHECK (store_id ~ '^[a-z0-9-]{1,64}$'),
    merchant_actor_id text NOT NULL CONSTRAINT store_commission_receivable_actor_domain CHECK (wlt.valid_actor_id(merchant_actor_id)),
    agreement_version bigint NOT NULL CHECK (agreement_version BETWEEN 1 AND 9007199254740991),
    qualified_product_value_yer bigint NOT NULL CHECK (qualified_product_value_yer > 0),
    commission_basis_points integer NOT NULL CHECK (commission_basis_points BETWEEN 1 AND 10000),
    receivable_amount_yer bigint NOT NULL CHECK (
        receivable_amount_yer > 0
        AND receivable_amount_yer = ((qualified_product_value_yer::numeric * commission_basis_points::numeric) / 10000)::bigint
    ),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
CREATE INDEX store_commission_receivables_store ON wlt.store_commission_receivables(store_id);
CREATE INDEX store_commission_receivables_merchant ON wlt.store_commission_receivables(merchant_actor_id);

CREATE TABLE wlt.store_commission_remittances (
    remittance_id text PRIMARY KEY CHECK (remittance_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    store_id text NOT NULL CHECK (store_id ~ '^[a-z0-9-]{1,64}$'),
    merchant_actor_id text NOT NULL CONSTRAINT store_commission_remittance_actor_domain CHECK (wlt.valid_actor_id(merchant_actor_id)),
    clearance_kind text NOT NULL CHECK (clearance_kind IN ('VERIFIED_REMITTANCE', 'LAWFUL_OFFSET', 'REVERSAL')),
    amount_yer bigint NOT NULL CHECK (amount_yer > 0),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    evidence_reference text NOT NULL UNIQUE CHECK (char_length(evidence_reference) BETWEEN 4 AND 128 AND evidence_reference = btrim(evidence_reference) AND evidence_reference !~ '[[:cntrl:]]'),
    recorded_by text NOT NULL CONSTRAINT store_commission_remittance_recorder_domain CHECK (wlt.valid_actor_id(recorded_by)),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300 AND reason = btrim(reason) AND reason !~ '[[:cntrl:]]'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
CREATE INDEX store_commission_remittances_store ON wlt.store_commission_remittances(store_id);
CREATE INDEX store_commission_remittances_merchant ON wlt.store_commission_remittances(merchant_actor_id);

CREATE TRIGGER store_commission_receivables_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.store_commission_receivables FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();
CREATE TRIGGER store_commission_remittances_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.store_commission_remittances FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

-- One derived Store-level read model for commission receivables:
-- total_accrued_yer = total_cleared_yer + outstanding_yer.
CREATE VIEW wlt.store_commission_receivable_balances WITH (security_barrier = true) AS
SELECT r.store_id,
       COALESCE(sum(r.receivable_amount_yer), 0) AS total_accrued_yer,
       COALESCE((
           SELECT sum(m.amount_yer) FROM wlt.store_commission_remittances m
           WHERE m.store_id = r.store_id
       ), 0) AS total_cleared_yer,
       COALESCE(sum(r.receivable_amount_yer), 0)
       - COALESCE((
           SELECT sum(m.amount_yer) FROM wlt.store_commission_remittances m
           WHERE m.store_id = r.store_id
       ), 0) AS outstanding_yer,
       count(r.receivable_id) AS receivable_count,
       COALESCE((
           SELECT count(m.remittance_id) FROM wlt.store_commission_remittances m
           WHERE m.store_id = r.store_id
       ), 0) AS remittance_count
FROM wlt.store_commission_receivables r
GROUP BY r.store_id;
REVOKE ALL ON wlt.store_commission_receivable_balances FROM PUBLIC;
GRANT SELECT ON wlt.store_commission_receivable_balances TO bthwani_wlt_runtime;

-- Owner-only transactional accrual: once per Order, exact integer YER math,
-- idempotent replay on identical payload, conflict on mismatch.
CREATE FUNCTION wlt.record_store_commission_receivable(
    p_receivable text, p_order text, p_store text, p_merchant text,
    p_agreement_version bigint, p_qualified_value bigint, p_bps integer
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $accrue$
DECLARE
    prior wlt.store_commission_receivables%ROWTYPE;
    computed_yer bigint;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner'
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_receivable IS NULL OR p_receivable !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_order IS NULL OR p_order !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_store IS NULL OR p_store !~ '^[a-z0-9-]{1,64}$'
       OR wlt.valid_actor_id(p_merchant) IS NOT TRUE
       OR p_agreement_version IS NULL OR p_agreement_version NOT BETWEEN 1 AND 9007199254740991
       OR p_qualified_value IS NULL OR p_qualified_value <= 0
       OR p_bps IS NULL OR p_bps NOT BETWEEN 1 AND 10000 THEN
        RAISE EXCEPTION 'invalid store commission receivable' USING ERRCODE = '23514';
    END IF;
    computed_yer := ((p_qualified_value::numeric * p_bps::numeric) / 10000)::bigint;
    IF computed_yer <= 0 THEN
        RAISE EXCEPTION 'nonpositive computed commission receivable' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:store-commission-receivables:' || p_store, 0));
    SELECT * INTO prior FROM wlt.store_commission_receivables WHERE receivable_id = p_receivable;
    IF FOUND THEN
        IF prior.order_id = p_order AND prior.store_id = p_store
           AND prior.merchant_actor_id = p_merchant
           AND prior.agreement_version = p_agreement_version
           AND prior.qualified_product_value_yer = p_qualified_value
           AND prior.commission_basis_points = p_bps
           AND prior.receivable_amount_yer = computed_yer THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'conflicting commission receivable replay' USING ERRCODE = '23505';
    END IF;
    INSERT INTO wlt.store_commission_receivables (
        receivable_id, order_id, store_id, merchant_actor_id,
        agreement_version, qualified_product_value_yer, commission_basis_points, receivable_amount_yer
    ) VALUES (
        p_receivable, p_order, p_store, p_merchant,
        p_agreement_version, p_qualified_value, p_bps, computed_yer
    );
    RETURN 'RECORDED';
END;
$accrue$;

-- Runtime-admitted transactional clearance: advisory-locked per Store so concurrent
-- remittances cannot over-clear outstanding_yer, and bound to the same liable Merchant.
CREATE FUNCTION wlt.record_store_commission_remittance(
    p_remittance text, p_operation text, p_store text, p_merchant text,
    p_kind text, p_amount bigint, p_evidence_ref text, p_recorded_by text, p_reason text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $remit$
DECLARE
    prior wlt.store_commission_remittances%ROWTYPE;
    accrued_for_merchant numeric;
    cleared_for_merchant numeric;
    outstanding_for_store numeric;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner'
        OR session_user NOT IN ('bthwani_wlt_owner', 'bthwani_wlt_runtime')
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/runtime read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_remittance IS NULL OR p_remittance !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_store IS NULL OR p_store !~ '^[a-z0-9-]{1,64}$'
       OR wlt.valid_actor_id(p_merchant) IS NOT TRUE
       OR p_kind IS NULL OR p_kind NOT IN ('VERIFIED_REMITTANCE', 'LAWFUL_OFFSET', 'REVERSAL')
       OR p_amount IS NULL OR p_amount <= 0
       OR p_evidence_ref IS NULL OR char_length(p_evidence_ref) NOT BETWEEN 4 AND 128
       OR p_evidence_ref <> btrim(p_evidence_ref) OR p_evidence_ref ~ '[[:cntrl:]]'
       OR wlt.valid_actor_id(p_recorded_by) IS NOT TRUE
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300
       OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid store commission remittance' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:store-commission-receivables:' || p_store, 0));
    SELECT * INTO prior FROM wlt.store_commission_remittances WHERE remittance_id = p_remittance;
    IF FOUND THEN
        IF prior.operation_id = p_operation AND prior.store_id = p_store
           AND prior.merchant_actor_id = p_merchant
           AND prior.clearance_kind = p_kind
           AND prior.amount_yer = p_amount
           AND prior.evidence_reference = p_evidence_ref
           AND prior.recorded_by = p_recorded_by
           AND prior.reason = p_reason THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'conflicting commission remittance replay' USING ERRCODE = '23505';
    END IF;
    SELECT COALESCE(sum(receivable_amount_yer), 0) INTO accrued_for_merchant
    FROM wlt.store_commission_receivables
    WHERE store_id = p_store AND merchant_actor_id = p_merchant;
    SELECT COALESCE(sum(amount_yer), 0) INTO cleared_for_merchant
    FROM wlt.store_commission_remittances
    WHERE store_id = p_store AND merchant_actor_id = p_merchant;
    SELECT COALESCE(outstanding_yer, 0) INTO outstanding_for_store
    FROM wlt.store_commission_receivable_balances
    WHERE store_id = p_store;
    IF accrued_for_merchant - cleared_for_merchant < p_amount OR COALESCE(outstanding_for_store, 0) < p_amount THEN
        RAISE EXCEPTION 'commission remittance exceeds outstanding receivable' USING ERRCODE = '23514';
    END IF;
    INSERT INTO wlt.store_commission_remittances (
        remittance_id, operation_id, store_id, merchant_actor_id,
        clearance_kind, amount_yer, evidence_reference, recorded_by, reason
    ) VALUES (
        p_remittance, p_operation, p_store, p_merchant,
        p_kind, p_amount, p_evidence_ref, p_recorded_by, p_reason
    );
    RETURN 'RECORDED';
END;
$remit$;

REVOKE ALL ON FUNCTION wlt.record_store_commission_receivable(text, text, text, text, bigint, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION wlt.record_store_commission_remittance(text, text, text, text, text, bigint, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.record_store_commission_remittance(text, text, text, text, text, bigint, text, text, text) TO bthwani_wlt_runtime;
