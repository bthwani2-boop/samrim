-- Isolated WLT owner baseline for Captain physical COD coverage, atomic hold,
-- pre-collection release and once-only collection debit (governance/finance.md).
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT Captain COD coverage baseline requires isolated owner';
    END IF;
END;
$isolation$;

CREATE TABLE wlt.captain_cod_holds (
    assignment_id text PRIMARY KEY CHECK (assignment_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    order_id text NOT NULL CHECK (order_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    captain_actor_id text NOT NULL CONSTRAINT captain_cod_hold_actor_domain CHECK (wlt.valid_actor_id(captain_actor_id)),
    store_id text NOT NULL CHECK (store_id ~ '^[a-z0-9-]{1,64}$'),
    relationship_revision bigint NOT NULL CHECK (relationship_revision BETWEEN 1 AND 9007199254740991),
    order_total_yer bigint NOT NULL CHECK (order_total_yer > 0),
    cash_yer bigint NOT NULL CHECK (cash_yer > 0 AND cash_yer <= order_total_yer),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
CREATE INDEX captain_cod_holds_actor ON wlt.captain_cod_holds(captain_actor_id);
CREATE INDEX captain_cod_holds_order ON wlt.captain_cod_holds(order_id);

CREATE TABLE wlt.captain_cod_releases (
    assignment_id text PRIMARY KEY REFERENCES wlt.captain_cod_holds(assignment_id),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300 AND reason = btrim(reason) AND reason !~ '[[:cntrl:]]'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE TABLE wlt.captain_cod_collections (
    assignment_id text PRIMARY KEY REFERENCES wlt.captain_cod_holds(assignment_id),
    order_id text NOT NULL UNIQUE CHECK (order_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    captain_actor_id text NOT NULL CONSTRAINT captain_cod_collection_actor_domain CHECK (wlt.valid_actor_id(captain_actor_id)),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    debited_cash_yer bigint NOT NULL CHECK (debited_cash_yer > 0),
    currency text NOT NULL DEFAULT 'YER' CHECK (currency = 'YER'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
CREATE INDEX captain_cod_collections_actor ON wlt.captain_cod_collections(captain_actor_id);

CREATE TRIGGER captain_cod_holds_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.captain_cod_holds FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();
CREATE TRIGGER captain_cod_releases_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.captain_cod_releases FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();
CREATE TRIGGER captain_cod_collections_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.captain_cod_collections FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

-- One derived read model for Captain physical COD cover:
-- posted personal funding minus active holds minus debited collections.
CREATE VIEW wlt.captain_cod_coverage WITH (security_barrier = true) AS
SELECT b.actor_id,
       b.balance_yer AS posted_personal_funding_yer,
       COALESCE((
           SELECT sum(h.cash_yer) FROM wlt.captain_cod_holds h
           WHERE h.captain_actor_id = b.actor_id
             AND NOT EXISTS (SELECT 1 FROM wlt.captain_cod_releases r WHERE r.assignment_id = h.assignment_id)
             AND NOT EXISTS (SELECT 1 FROM wlt.captain_cod_collections c WHERE c.assignment_id = h.assignment_id)
       ), 0) AS active_cod_hold_yer,
       COALESCE((
           SELECT sum(c.debited_cash_yer) FROM wlt.captain_cod_collections c
           WHERE c.captain_actor_id = b.actor_id
       ), 0) AS debited_cod_yer,
       b.balance_yer
       - COALESCE((
           SELECT sum(h.cash_yer) FROM wlt.captain_cod_holds h
           WHERE h.captain_actor_id = b.actor_id
             AND NOT EXISTS (SELECT 1 FROM wlt.captain_cod_releases r WHERE r.assignment_id = h.assignment_id)
             AND NOT EXISTS (SELECT 1 FROM wlt.captain_cod_collections c WHERE c.assignment_id = h.assignment_id)
       ), 0)
       - COALESCE((
           SELECT sum(c.debited_cash_yer) FROM wlt.captain_cod_collections c
           WHERE c.captain_actor_id = b.actor_id
       ), 0) AS available_cod_cover_yer
FROM wlt.captain_personal_funding_balances b;
REVOKE ALL ON wlt.captain_cod_coverage FROM PUBLIC;
GRANT SELECT ON wlt.captain_cod_coverage TO bthwani_wlt_runtime;

CREATE VIEW wlt.captain_cod_hold_readback WITH (security_barrier = true) AS
SELECT h.captain_actor_id, h.assignment_id, h.order_id, h.store_id,
       h.relationship_revision, h.order_total_yer, h.cash_yer, h.currency,
       CASE
           WHEN c.assignment_id IS NOT NULL THEN 'DEBITED'
           WHEN r.assignment_id IS NOT NULL THEN 'RELEASED'
           ELSE 'HELD'
       END AS state
FROM wlt.captain_cod_holds h
LEFT JOIN wlt.captain_cod_releases r USING (assignment_id)
LEFT JOIN wlt.captain_cod_collections c USING (assignment_id);
REVOKE ALL ON wlt.captain_cod_hold_readback FROM PUBLIC;
GRANT SELECT ON wlt.captain_cod_hold_readback TO bthwani_wlt_runtime;

CREATE FUNCTION wlt.available_captain_cod_cover_yer(p_actor text) RETURNS numeric
LANGUAGE sql STABLE SET search_path = pg_catalog AS $available$
    SELECT COALESCE((SELECT available_cod_cover_yer FROM wlt.captain_cod_coverage WHERE actor_id = p_actor), 0);
$available$;

-- Owner-only transactional boundary: requires active Captain relationship,
-- strict > order_total_yer coverage, and reserves 100% of positive cash_yer.
CREATE FUNCTION wlt.reserve_captain_cod_coverage(
    p_assignment text, p_order text, p_captain text, p_store text, p_order_total bigint, p_cash bigint
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $hold$
DECLARE
    prior wlt.captain_cod_holds%ROWTYPE;
    active_revision bigint;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner'
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_assignment IS NULL OR p_assignment !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_order IS NULL OR p_order !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_captain) IS NOT TRUE
       OR p_store IS NULL OR p_store !~ '^[a-z0-9-]{1,64}$'
       OR p_order_total IS NULL OR p_order_total <= 0
       OR p_cash IS NULL OR p_cash <= 0 OR p_cash > p_order_total THEN
        RAISE EXCEPTION 'invalid captain COD hold' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:cod-order:' || p_order, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:wallet:' || p_captain, 0));
    SELECT * INTO prior FROM wlt.captain_cod_holds WHERE assignment_id = p_assignment;
    IF FOUND THEN
        IF ROW(prior.order_id, prior.captain_actor_id, prior.store_id, prior.order_total_yer, prior.cash_yer)
           IS DISTINCT FROM ROW(p_order, p_captain, p_store, p_order_total, p_cash) THEN
            RAISE EXCEPTION 'captain COD hold payload conflict' USING ERRCODE = '23505';
        END IF;
        IF EXISTS (SELECT 1 FROM wlt.captain_cod_collections WHERE assignment_id = p_assignment) THEN
            RETURN 'DEBITED';
        END IF;
        IF EXISTS (SELECT 1 FROM wlt.captain_cod_releases WHERE assignment_id = p_assignment) THEN
            RETURN 'RELEASED';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    IF EXISTS (SELECT 1 FROM wlt.captain_cod_collections WHERE order_id = p_order) THEN
        RAISE EXCEPTION 'order COD already debited' USING ERRCODE = '23505';
    END IF;
    IF EXISTS (
        SELECT 1 FROM wlt.captain_cod_holds h
        WHERE h.order_id = p_order
          AND NOT EXISTS (SELECT 1 FROM wlt.captain_cod_releases r WHERE r.assignment_id = h.assignment_id)
    ) THEN
        RAISE EXCEPTION 'order already has an active COD hold' USING ERRCODE = '23505';
    END IF;
    SELECT r.revision INTO active_revision FROM wlt.current_captain_financial_relationship(p_captain) r;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'captain financial relationship inactive' USING ERRCODE = '23514';
    END IF;
    IF wlt.available_captain_cod_cover_yer(p_captain) <= p_order_total THEN
        RAISE EXCEPTION 'insufficient captain COD coverage' USING ERRCODE = '23514';
    END IF;
    INSERT INTO wlt.captain_cod_holds(
        assignment_id, order_id, captain_actor_id, store_id, relationship_revision, order_total_yer, cash_yer
    ) VALUES (
        p_assignment, p_order, p_captain, p_store, active_revision, p_order_total, p_cash
    );
    RETURN 'HELD';
END;
$hold$;

CREATE FUNCTION wlt.release_captain_cod_hold(
    p_assignment text, p_captain text, p_operation text, p_reason text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $release$
DECLARE
    hold wlt.captain_cod_holds%ROWTYPE;
    prior wlt.captain_cod_releases%ROWTYPE;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner'
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_assignment IS NULL OR p_assignment !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_captain) IS NOT TRUE
       OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$'
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300
       OR p_reason <> btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid captain COD release' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO hold FROM wlt.captain_cod_holds WHERE assignment_id = p_assignment;
    IF NOT FOUND OR hold.captain_actor_id <> p_captain THEN
        RAISE EXCEPTION 'captain COD hold unavailable' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:cod-order:' || hold.order_id, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:wallet:' || p_captain, 0));
    IF EXISTS (SELECT 1 FROM wlt.captain_cod_collections WHERE assignment_id = p_assignment) THEN
        RAISE EXCEPTION 'cannot release debited COD hold' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO prior FROM wlt.captain_cod_releases WHERE assignment_id = p_assignment;
    IF FOUND THEN
        IF prior.operation_id <> p_operation OR prior.reason <> p_reason THEN
            RAISE EXCEPTION 'captain COD release payload conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    INSERT INTO wlt.captain_cod_releases(assignment_id, operation_id, reason)
    VALUES (p_assignment, p_operation, p_reason);
    RETURN 'RELEASED';
END;
$release$;

CREATE FUNCTION wlt.debit_captain_cod_collection(
    p_assignment text, p_captain text, p_operation text
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog AS $debit$
DECLARE
    hold wlt.captain_cod_holds%ROWTYPE;
    prior wlt.captain_cod_collections%ROWTYPE;
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner'
        OR current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE = '42501';
    END IF;
    IF p_assignment IS NULL OR p_assignment !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_captain) IS NOT TRUE
       OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$' THEN
        RAISE EXCEPTION 'invalid captain COD collection' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO hold FROM wlt.captain_cod_holds WHERE assignment_id = p_assignment;
    IF NOT FOUND OR hold.captain_actor_id <> p_captain THEN
        RAISE EXCEPTION 'captain COD hold unavailable' USING ERRCODE = '23514';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:cod-order:' || hold.order_id, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:wallet:' || p_captain, 0));
    SELECT * INTO prior FROM wlt.captain_cod_collections WHERE assignment_id = p_assignment;
    IF FOUND THEN
        IF prior.operation_id <> p_operation THEN
            RAISE EXCEPTION 'captain COD collection payload conflict' USING ERRCODE = '23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    IF EXISTS (SELECT 1 FROM wlt.captain_cod_releases WHERE assignment_id = p_assignment) THEN
        RAISE EXCEPTION 'cannot debit released COD hold' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM wlt.captain_cod_collections WHERE order_id = hold.order_id) THEN
        RAISE EXCEPTION 'order COD already debited' USING ERRCODE = '23505';
    END IF;
    INSERT INTO wlt.captain_cod_collections(assignment_id, order_id, captain_actor_id, operation_id, debited_cash_yer)
    VALUES (p_assignment, hold.order_id, p_captain, p_operation, hold.cash_yer);
    RETURN 'DEBITED';
END;
$debit$;

-- Protect Captain personal funding backing active COD holds or debited collections
-- from reversal, sharing the exact per-actor advisory lock.
CREATE OR REPLACE FUNCTION wlt.guard_reserved_funding_reversal() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $guard$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'read committed required for funding reversal' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:wallet:' || NEW.actor_id, 0));
    IF NOT EXISTS (SELECT 1 FROM wlt.wallet_funding_journal WHERE reverses_funding_id = NEW.reverses_funding_id)
       AND (CASE NEW.beneficiary_role
           WHEN 'customer' THEN wlt.available_order_wallet_yer(NEW.actor_id)
           WHEN 'captain' THEN wlt.available_captain_cod_cover_yer(NEW.actor_id)
           ELSE 0 END) < NEW.amount_yer THEN
        RAISE EXCEPTION 'funding reserved or insufficient' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$guard$;

REVOKE ALL ON wlt.captain_cod_holds, wlt.captain_cod_releases, wlt.captain_cod_collections FROM PUBLIC;
REVOKE ALL ON FUNCTION wlt.available_captain_cod_cover_yer(text),
    wlt.reserve_captain_cod_coverage(text, text, text, text, bigint, bigint),
    wlt.release_captain_cod_hold(text, text, text, text),
    wlt.debit_captain_cod_collection(text, text, text),
    wlt.guard_reserved_funding_reversal() FROM PUBLIC;
