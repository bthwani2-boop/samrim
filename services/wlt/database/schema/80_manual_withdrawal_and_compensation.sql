-- Isolated WLT owner baseline for exceptional Customer manual withdrawal
-- (with segregation of duties) and once-only Order line refund compensation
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
CREATE TRIGGER order_refund_compensations_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.order_refund_compensations FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

-- Derive availability once from posted liability and every outstanding claim
-- on the Customer wallet. A withdrawal approval reserves funds until there is
-- an admitted release or a reconciled ledger debit.
CREATE VIEW wlt.customer_wallet_availability WITH (security_barrier=true) AS
SELECT b.actor_id,b.balance_yer,
       b.balance_yer-COALESCE((
           SELECT sum(hold.amount_yer)
           FROM (
               SELECT a.wallet_yer AS amount_yer
               FROM wlt.order_payment_allocations a
               WHERE a.actor_id=b.actor_id AND a.wallet_yer>0
                 AND NOT EXISTS (SELECT 1 FROM wlt.order_payment_releases r WHERE r.checkout_id=a.checkout_id)
               UNION ALL
               SELECT e.amount_yer
               FROM wlt.customer_manual_withdrawal_events e
               WHERE e.customer_actor_id=b.actor_id AND e.stage='APPROVED_HELD'
                 AND NOT EXISTS (SELECT 1 FROM wlt.customer_manual_withdrawal_events r
                                 WHERE r.withdrawal_id=e.withdrawal_id AND r.stage='REJECTED')
           ) hold
       ),0) AS available_yer
FROM wlt.customer_wallet_balances b;
REVOKE ALL ON wlt.customer_wallet_availability FROM PUBLIC;
GRANT SELECT ON wlt.customer_wallet_availability TO bthwani_wlt_runtime;

CREATE FUNCTION wlt.available_order_wallet_yer(p_actor text) RETURNS numeric
LANGUAGE sql STABLE SET search_path=pg_catalog AS $available$
    SELECT COALESCE((SELECT available_yer FROM wlt.customer_wallet_availability WHERE actor_id=p_actor),0);
$available$;
REVOKE ALL ON FUNCTION wlt.available_order_wallet_yer(text) FROM PUBLIC;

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
-- segregation of duties (requester != approver != reconciler) and balance cap.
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
        IF wlt.available_order_wallet_yer(p_customer) < p_amount THEN
            RAISE EXCEPTION 'insufficient available customer wallet balance' USING ERRCODE = '23514';
        END IF;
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

-- Owner-only once-only narrow platform-funded full-item removal compensation.
CREATE FUNCTION wlt.record_order_refund_compensation(
    p_adjustment text, p_order text, p_line text, p_customer text,
    p_line_amount bigint, p_comp_amount bigint, p_approved_by text, p_reason text
) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $comp$
DECLARE
    prior wlt.order_refund_compensations%ROWTYPE;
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
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:order-comp:' || p_line, 0));
    SELECT * INTO prior FROM wlt.order_refund_compensations WHERE adjustment_id = p_adjustment;
    IF FOUND THEN
        IF prior.order_id = p_order AND prior.order_line_id = p_line
           AND prior.customer_actor_id = p_customer
           AND prior.original_line_amount_yer = p_line_amount
           AND prior.compensated_amount_yer = p_comp_amount
           AND prior.approved_by = p_approved_by AND prior.reason = p_reason THEN
            RETURN 'REPLAYED';
        END IF;
        RAISE EXCEPTION 'conflicting order refund compensation replay' USING ERRCODE = '23505';
    END IF;
    INSERT INTO wlt.order_refund_compensations (
        adjustment_id, order_id, order_line_id, customer_actor_id,
        original_line_amount_yer, compensated_amount_yer, approved_by, reason
    ) VALUES (
        p_adjustment, p_order, p_line, p_customer,
        p_line_amount, p_comp_amount, p_approved_by, p_reason
    );
    RETURN 'RECORDED';
END;
$comp$;

REVOKE ALL ON FUNCTION wlt.record_customer_manual_withdrawal_event(text, text, text, text, bigint, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.record_customer_manual_withdrawal_event(text, text, text, text, bigint, text, text, text) TO bthwani_wlt_runtime;
REVOKE ALL ON FUNCTION wlt.record_order_refund_compensation(text, text, text, text, bigint, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION wlt.record_order_refund_compensation(text, text, text, text, bigint, bigint, text, text) TO bthwani_wlt_runtime;
