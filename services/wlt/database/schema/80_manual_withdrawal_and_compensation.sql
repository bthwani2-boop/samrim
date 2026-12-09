-- Isolated WLT owner baseline for exceptional Customer manual withdrawal
-- (with segregation of duties, shared wallet holds, independent release and
-- reconciled ledger debit) and once-only Order line refund compensation
-- (governance/finance.md).
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT withdrawal/compensation baseline requires isolated owner';
    END IF;
END;
$isolation$;

CREATE TABLE wlt.customer_manual_withdrawal_events (
    withdrawal_id text NOT NULL CHECK (withdrawal_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    stage text NOT NULL CHECK (stage IN ('REQUESTED', 'APPROVED_HELD', 'RECONCILED_COMPLETED', 'REJECTED')),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    customer_actor_id text NOT NULL CONSTRAINT manual_withdrawal_customer_domain CHECK (wlt.valid_actor_id(customer_actor_id)),
    amount_yer bigint NOT NULL CHECK (amount_yer > 0),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    actor_id text NOT NULL CONSTRAINT manual_withdrawal_operator_domain CHECK (wlt.valid_actor_id(actor_id)),
    statement_reference text UNIQUE CHECK (statement_reference IS NULL OR (char_length(statement_reference) BETWEEN 4 AND 128 AND statement_reference = btrim(statement_reference) AND statement_reference !~ '[[:cntrl:]]')),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300 AND reason = btrim(reason) AND reason !~ '[[:cntrl:]]'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    PRIMARY KEY (withdrawal_id, stage),
    CHECK ((stage = 'RECONCILED_COMPLETED' AND statement_reference IS NOT NULL) OR (stage <> 'RECONCILED_COMPLETED' AND statement_reference IS NULL))
);
CREATE INDEX manual_withdrawal_customer ON wlt.customer_manual_withdrawal_events(customer_actor_id);

-- Independently verified transfer and official statement evidence bound to
-- the settled ledger debit posting for a reconciled Customer manual withdrawal.
CREATE TABLE wlt.customer_manual_withdrawal_reconciliations (
    withdrawal_id text PRIMARY KEY CHECK (withdrawal_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    posting_id text NOT NULL UNIQUE REFERENCES wlt.wallet_ledger_postings(posting_id),
    destination_reference text NOT NULL CHECK (char_length(destination_reference) BETWEEN 4 AND 128 AND destination_reference = btrim(destination_reference) AND destination_reference !~ '[[:cntrl:]]'),
    transfer_receipt text NOT NULL UNIQUE CHECK (char_length(transfer_receipt) BETWEEN 4 AND 128 AND transfer_receipt = btrim(transfer_receipt) AND transfer_receipt !~ '[[:cntrl:]]'),
    statement_reference text NOT NULL UNIQUE CHECK (char_length(statement_reference) BETWEEN 4 AND 128 AND statement_reference = btrim(statement_reference) AND statement_reference !~ '[[:cntrl:]]'),
    reconciled_by text NOT NULL CONSTRAINT manual_withdrawal_reconciler_domain CHECK (wlt.valid_actor_id(reconciled_by)),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
REVOKE ALL ON wlt.customer_manual_withdrawal_reconciliations FROM PUBLIC;

CREATE TABLE wlt.order_refund_compensations (
    adjustment_id text PRIMARY KEY CHECK (adjustment_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    order_id text NOT NULL CHECK (order_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    order_line_id text NOT NULL UNIQUE CHECK (order_line_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    customer_actor_id text NOT NULL CONSTRAINT refund_comp_customer_domain CHECK (wlt.valid_actor_id(customer_actor_id)),
    original_line_amount_yer bigint NOT NULL CHECK (original_line_amount_yer > 0),
    compensated_amount_yer bigint NOT NULL CHECK (compensated_amount_yer > 0 AND compensated_amount_yer <= original_line_amount_yer),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    approved_by text NOT NULL CONSTRAINT refund_comp_approver_domain CHECK (wlt.valid_actor_id(approved_by)),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300 AND reason = btrim(reason) AND reason !~ '[[:cntrl:]]'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
CREATE INDEX order_refund_compensations_order ON wlt.order_refund_compensations(order_id);
CREATE INDEX order_refund_compensations_customer ON wlt.order_refund_compensations(customer_actor_id);

CREATE TRIGGER manual_withdrawal_events_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.customer_manual_withdrawal_events FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();
CREATE TRIGGER manual_withdrawal_reconciliations_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.customer_manual_withdrawal_reconciliations FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();
CREATE TRIGGER order_refund_compensations_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.order_refund_compensations FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

CREATE VIEW wlt.customer_manual_withdrawal_status WITH (security_barrier = true) AS
SELECT DISTINCT ON (e.withdrawal_id)
       e.withdrawal_id, e.customer_actor_id, e.amount_yer, e.currency,
       e.stage AS current_stage, e.statement_reference, e.recorded_at
FROM wlt.customer_manual_withdrawal_events e
ORDER BY e.withdrawal_id,
         CASE e.stage
             WHEN 'RECONCILED_COMPLETED' THEN 4
             WHEN 'REJECTED' THEN 3
             WHEN 'APPROVED_HELD' THEN 2
             ELSE 1
         END DESC;
REVOKE ALL ON wlt.customer_manual_withdrawal_status FROM PUBLIC;
GRANT SELECT ON wlt.customer_manual_withdrawal_status TO bthwani_wlt_runtime;

CREATE VIEW wlt.order_refund_compensation_readback WITH (security_barrier = true) AS
SELECT c.adjustment_id, c.order_id, c.order_line_id, c.customer_actor_id,
       c.original_line_amount_yer, c.compensated_amount_yer, c.currency, c.recorded_at
FROM wlt.order_refund_compensations c;
REVOKE ALL ON wlt.order_refund_compensation_readback FROM PUBLIC;
GRANT SELECT ON wlt.order_refund_compensation_readback TO bthwani_wlt_runtime;

-- Owner-only transactional manual withdrawal stage transition with strict
-- segregation of duties (requester != approver) and unified wallet hold creation.
CREATE FUNCTION wlt.record_customer_manual_withdrawal_event(
    p_withdrawal text, p_stage text, p_operation text, p_customer text,
    p_amount bigint, p_actor text, p_statement_ref text, p_reason text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $withdraw$
DECLARE
    prior wlt.customer_manual_withdrawal_events%ROWTYPE;
    req wlt.customer_manual_withdrawal_events%ROWTYPE;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev'
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_withdrawal IS NULL OR p_withdrawal !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_stage IS NULL OR p_stage NOT IN ('REQUESTED', 'APPROVED_HELD', 'RECONCILED_COMPLETED', 'REJECTED')
       OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_customer) IS NOT TRUE
       OR p_amount IS NULL OR p_amount <= 0
       OR wlt.valid_actor_id(p_actor) IS NOT TRUE
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300 OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]'
       OR (p_stage = 'RECONCILED_COMPLETED' AND (p_statement_ref IS NULL OR char_length(p_statement_ref) NOT BETWEEN 4 AND 128 OR p_statement_ref <> btrim(p_statement_ref) OR p_statement_ref ~ '[[:cntrl:]]'))
       OR (p_stage <> 'RECONCILED_COMPLETED' AND p_statement_ref IS NOT NULL) THEN
        RAISE EXCEPTION 'invalid customer manual withdrawal event' USING ERRCODE = '23514';
    END IF;
    PERFORM wlt.lock_wallet_rights(p_customer);
    IF p_stage = 'RECONCILED_COMPLETED' THEN
        RAISE EXCEPTION 'withdrawal reconciliation requires independently verified transfer evidence' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO prior FROM wlt.customer_manual_withdrawal_events WHERE operation_id = p_operation;
    IF FOUND THEN
        IF prior.withdrawal_id = p_withdrawal AND prior.stage = p_stage
           AND prior.customer_actor_id = p_customer AND prior.amount_yer = p_amount
           AND prior.actor_id = p_actor AND prior.statement_reference IS NOT DISTINCT FROM p_statement_ref
           AND prior.reason = p_reason THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'conflicting manual withdrawal replay' USING ERRCODE = '23505';
    END IF;
    IF p_stage = 'APPROVED_HELD' THEN
        SELECT * INTO req FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage = 'REQUESTED';
        IF NOT FOUND OR req.customer_actor_id <> p_customer OR req.amount_yer <> p_amount OR req.actor_id = p_actor THEN
            RAISE EXCEPTION 'manual withdrawal approval requires distinct prior request' USING ERRCODE = '23514';
        END IF;
        IF EXISTS (SELECT 1 FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage = 'REJECTED') THEN
            RAISE EXCEPTION 'rejected withdrawal cannot be approved' USING ERRCODE = '23514';
        END IF;
        IF wlt.available_customer_wallet_yer(p_customer) < p_amount THEN
            RAISE EXCEPTION 'insufficient available customer wallet balance' USING ERRCODE = '23514';
        END IF;
        INSERT INTO wlt.customer_wallet_holds (hold_kind, hold_id, actor_id, amount_yer)
        VALUES ('MANUAL_WITHDRAWAL', p_withdrawal, p_customer, p_amount);
    ELSIF p_stage = 'REJECTED' THEN
        SELECT * INTO req FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage = 'REQUESTED';
        IF NOT FOUND OR req.customer_actor_id <> p_customer OR req.amount_yer <> p_amount THEN
            RAISE EXCEPTION 'manual withdrawal rejection requires prior request' USING ERRCODE = '23514';
        END IF;
        IF EXISTS (SELECT 1 FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage = 'APPROVED_HELD') THEN
            RAISE EXCEPTION 'held withdrawal requires independent release evidence' USING ERRCODE = '23514';
        END IF;
    END IF;
    INSERT INTO wlt.customer_manual_withdrawal_events (
        withdrawal_id, stage, operation_id, customer_actor_id, amount_yer, actor_id, statement_reference, reason
    ) VALUES (
        p_withdrawal, p_stage, p_operation, p_customer, p_amount, p_actor, p_statement_ref, p_reason
    );
    RETURN 'RECORDED';
END;
$withdraw$;

-- Independently authorized release of a held manual withdrawal when the
-- external transfer was confirmed not executed. Atomically releases the hold
-- and records the terminal REJECTED event under the shared wallet lock.
CREATE FUNCTION wlt.release_held_customer_manual_withdrawal(
    p_withdrawal text, p_operation text, p_customer text, p_actor text,
    p_release_evidence text, p_reason text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $release_wd$
DECLARE
    prior wlt.customer_manual_withdrawal_events%ROWTYPE;
    req wlt.customer_manual_withdrawal_events%ROWTYPE;
    held wlt.customer_manual_withdrawal_events%ROWTYPE;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev'
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_withdrawal IS NULL OR p_withdrawal !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_customer) IS NOT TRUE
       OR wlt.valid_actor_id(p_actor) IS NOT TRUE
       OR p_release_evidence IS NULL OR char_length(p_release_evidence) NOT BETWEEN 4 AND 128 OR p_release_evidence <> btrim(p_release_evidence) OR p_release_evidence ~ '[[:cntrl:]]'
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300 OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid held manual withdrawal release' USING ERRCODE = '23514';
    END IF;
    PERFORM wlt.lock_wallet_rights(p_customer);
    SELECT * INTO prior FROM wlt.customer_manual_withdrawal_events WHERE operation_id = p_operation;
    IF FOUND THEN
        IF prior.withdrawal_id = p_withdrawal AND prior.stage = 'REJECTED'
           AND prior.customer_actor_id = p_customer AND prior.actor_id = p_actor
           AND prior.reason = p_reason THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'conflicting manual withdrawal release replay' USING ERRCODE = '23505';
    END IF;
    SELECT * INTO req FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage = 'REQUESTED';
    SELECT * INTO held FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage = 'APPROVED_HELD';
    IF req.withdrawal_id IS NULL OR held.withdrawal_id IS NULL
       OR held.customer_actor_id <> p_customer
       OR req.actor_id = p_actor OR held.actor_id = p_actor THEN
        RAISE EXCEPTION 'held withdrawal release requires distinct independent authority' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage IN ('RECONCILED_COMPLETED', 'REJECTED')) THEN
        RAISE EXCEPTION 'withdrawal already finalized' USING ERRCODE = '23514';
    END IF;
    INSERT INTO wlt.customer_wallet_hold_resolutions (hold_kind, hold_id, resolution, operation_id, posting_id)
    VALUES ('MANUAL_WITHDRAWAL', p_withdrawal, 'RELEASED', p_operation, NULL);
    INSERT INTO wlt.customer_manual_withdrawal_events (
        withdrawal_id, stage, operation_id, customer_actor_id, amount_yer, actor_id, statement_reference, reason
    ) VALUES (
        p_withdrawal, 'REJECTED', p_operation, p_customer, held.amount_yer, p_actor, NULL, p_reason
    );
    RETURN 'RELEASED';
END;
$release_wd$;

-- Independently authorized reconciliation of a held Customer manual withdrawal.
-- Verifies 3-way segregation of duties (requester != approver != reconciler),
-- destination, unique transfer receipt and unique official statement reference,
-- then atomically posts the balanced ledger debit and settles the hold so
-- spendable availability never bounces.
CREATE FUNCTION wlt.reconcile_customer_manual_withdrawal(
    p_withdrawal text, p_operation text, p_customer text, p_amount bigint,
    p_actor text, p_destination_ref text, p_transfer_receipt text,
    p_statement_ref text, p_reason text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $reconcile_wd$
DECLARE
    prior wlt.customer_manual_withdrawal_reconciliations%ROWTYPE;
    prior_ev wlt.customer_manual_withdrawal_events%ROWTYPE;
    req wlt.customer_manual_withdrawal_events%ROWTYPE;
    held wlt.customer_manual_withdrawal_events%ROWTYPE;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev'
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_withdrawal IS NULL OR p_withdrawal !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_customer) IS NOT TRUE
       OR p_amount IS NULL OR p_amount <= 0
       OR wlt.valid_actor_id(p_actor) IS NOT TRUE
       OR p_destination_ref IS NULL OR char_length(p_destination_ref) NOT BETWEEN 4 AND 128 OR p_destination_ref <> btrim(p_destination_ref) OR p_destination_ref ~ '[[:cntrl:]]'
       OR p_transfer_receipt IS NULL OR char_length(p_transfer_receipt) NOT BETWEEN 4 AND 128 OR p_transfer_receipt <> btrim(p_transfer_receipt) OR p_transfer_receipt ~ '[[:cntrl:]]'
       OR p_statement_ref IS NULL OR char_length(p_statement_ref) NOT BETWEEN 4 AND 128 OR p_statement_ref <> btrim(p_statement_ref) OR p_statement_ref ~ '[[:cntrl:]]'
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300 OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid manual withdrawal reconciliation' USING ERRCODE = '23514';
    END IF;
    PERFORM wlt.lock_wallet_rights(p_customer);
    SELECT * INTO prior FROM wlt.customer_manual_withdrawal_reconciliations WHERE operation_id = p_operation;
    IF FOUND THEN
        SELECT * INTO prior_ev FROM wlt.customer_manual_withdrawal_events WHERE operation_id = p_operation;
        IF prior.withdrawal_id = p_withdrawal AND prior.destination_reference = p_destination_ref
           AND prior.transfer_receipt = p_transfer_receipt AND prior.statement_reference = p_statement_ref
           AND prior.reconciled_by = p_actor AND prior_ev.customer_actor_id = p_customer
           AND prior_ev.amount_yer = p_amount AND prior_ev.reason = p_reason THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'conflicting manual withdrawal reconciliation replay' USING ERRCODE = '23505';
    END IF;
    SELECT * INTO req FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage = 'REQUESTED';
    SELECT * INTO held FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage = 'APPROVED_HELD';
    IF req.withdrawal_id IS NULL OR held.withdrawal_id IS NULL
       OR held.customer_actor_id <> p_customer OR held.amount_yer <> p_amount
       OR req.actor_id = p_actor OR held.actor_id = p_actor THEN
        RAISE EXCEPTION 'manual withdrawal reconciliation requires distinct prior hold' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM wlt.customer_manual_withdrawal_events WHERE withdrawal_id = p_withdrawal AND stage IN ('RECONCILED_COMPLETED', 'REJECTED')) THEN
        RAISE EXCEPTION 'withdrawal already finalized' USING ERRCODE = '23514';
    END IF;
    INSERT INTO wlt.wallet_ledger_postings (
        posting_id, source_kind, source_id, operation_id, actor_id, beneficiary_role, amount_yer
    ) VALUES (
        p_operation, 'CUSTOMER_MANUAL_WITHDRAWAL', p_withdrawal, p_operation, p_customer, 'customer', p_amount
    );
    INSERT INTO wlt.customer_wallet_hold_resolutions (hold_kind, hold_id, resolution, operation_id, posting_id)
    VALUES ('MANUAL_WITHDRAWAL', p_withdrawal, 'SETTLED', p_operation, p_operation);
    INSERT INTO wlt.customer_manual_withdrawal_reconciliations (
        withdrawal_id, operation_id, posting_id, destination_reference, transfer_receipt, statement_reference, reconciled_by
    ) VALUES (
        p_withdrawal, p_operation, p_operation, p_destination_ref, p_transfer_receipt, p_statement_ref, p_actor
    );
    INSERT INTO wlt.customer_manual_withdrawal_events (
        withdrawal_id, stage, operation_id, customer_actor_id, amount_yer, actor_id, statement_reference, reason
    ) VALUES (
        p_withdrawal, 'RECONCILED_COMPLETED', p_operation, p_customer, p_amount, p_actor, p_statement_ref, p_reason
    );
    RETURN 'RECONCILED';
END;
$reconcile_wd$;

-- Keep the compensation command closed until both owners can prove a credit.
CREATE FUNCTION wlt.record_order_refund_compensation(
    p_adjustment text, p_order text, p_line text, p_customer text,
    p_line_amount bigint, p_comp_amount bigint, p_approved_by text, p_reason text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $comp$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev'
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_adjustment IS NULL OR p_adjustment !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_order IS NULL OR p_order !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_line IS NULL OR p_line !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_customer) IS NOT TRUE
       OR p_line_amount IS NULL OR p_line_amount <= 0
       OR p_comp_amount IS NULL OR p_comp_amount <= 0 OR p_comp_amount > p_line_amount
       OR wlt.valid_actor_id(p_approved_by) IS NOT TRUE
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300 OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid order refund compensation' USING ERRCODE = '23514';
    END IF;
    -- Caller amounts and adjustment IDs cannot establish a qualifying DSH
    -- adjustment, collected funds, or a posted WLT credit, including on replay.
    RAISE EXCEPTION 'compensation requires verified adjustment and collected funds' USING ERRCODE = '55000';
END;
$comp$;

REVOKE ALL ON FUNCTION wlt.record_customer_manual_withdrawal_event(text, text, text, text, bigint, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.record_customer_manual_withdrawal_event(text, text, text, text, bigint, text, text, text) TO bthwani_wlt_runtime;
REVOKE ALL ON FUNCTION wlt.release_held_customer_manual_withdrawal(text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.release_held_customer_manual_withdrawal(text, text, text, text, text, text) TO bthwani_wlt_runtime;
REVOKE ALL ON FUNCTION wlt.reconcile_customer_manual_withdrawal(text, text, text, bigint, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.reconcile_customer_manual_withdrawal(text, text, text, bigint, text, text, text, text, text) TO bthwani_wlt_runtime;
REVOKE ALL ON FUNCTION wlt.record_order_refund_compensation(text, text, text, text, bigint, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.record_order_refund_compensation(text, text, text, text, bigint, bigint, text, text) TO bthwani_wlt_runtime;
