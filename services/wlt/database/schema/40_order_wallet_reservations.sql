-- Isolated WLT owner preparation for BTH-17. An allocation is not a charge,
-- payable quote, accepted agreement, COD admission, or posted journal.
DO $isolation$
BEGIN
    IF current_database() <> 'bthwani_wlt_dev' OR current_user <> 'bthwani_wlt_owner' THEN
        RAISE EXCEPTION 'WLT reservation baseline requires isolated owner';
    END IF;
END;
$isolation$;

CREATE TABLE wlt.order_payment_allocations (
    checkout_id text PRIMARY KEY CHECK (checkout_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    actor_id text NOT NULL CONSTRAINT order_payment_actor_domain CHECK (wlt.valid_actor_id(actor_id)),
    store_id text NOT NULL CHECK (store_id ~ '^[a-z0-9-]{1,64}$'),
    quote_digest text NOT NULL CHECK (quote_digest ~ '^[0-9a-f]{64}$'),
    method text NOT NULL CHECK (method IN ('COD','WALLET','MIXED')),
    total_yer bigint NOT NULL CHECK (total_yer > 0),
    wallet_yer bigint NOT NULL CHECK (wallet_yer >= 0 AND wallet_yer <= total_yer),
    cash_yer bigint GENERATED ALWAYS AS (total_yer-wallet_yer) STORED,
    currency text NOT NULL DEFAULT 'YER' CHECK (currency='YER'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    CHECK ((method='COD' AND wallet_yer=0) OR (method='WALLET' AND wallet_yer=total_yer)
        OR (method='MIXED' AND wallet_yer>0 AND wallet_yer<total_yer))
);
CREATE INDEX order_payment_allocations_actor ON wlt.order_payment_allocations(actor_id);
CREATE TABLE wlt.order_payment_releases (
    checkout_id text PRIMARY KEY REFERENCES wlt.order_payment_allocations(checkout_id),
    operation_id text NOT NULL UNIQUE CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300 AND reason=btrim(reason) AND reason !~ '[[:cntrl:]]'),
    recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);
CREATE TRIGGER order_payment_allocations_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.order_payment_allocations FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();
CREATE TRIGGER order_payment_releases_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON wlt.order_payment_releases FOR EACH STATEMENT EXECUTE FUNCTION wlt.reject_funding_rewrite();

-- All decisions that consume, release or reverse wallet rights take the same
-- transaction lock before reading current availability.
CREATE FUNCTION wlt.lock_wallet_rights(p_actor text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $lock$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'read committed required for wallet rights' USING ERRCODE='42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('wlt:wallet:' || p_actor, 0));
END;
$lock$;
REVOKE ALL ON FUNCTION wlt.lock_wallet_rights(text) FROM PUBLIC;

-- Owner-only transaction boundary until DSH quote authenticity, current Identity
-- authorization, effective terms and a dedicated least-privilege command are implemented.
CREATE FUNCTION wlt.allocate_order_payment(p_checkout text,p_actor text,p_store text,p_digest text,p_method text,p_total bigint,p_wallet bigint)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog AS $reserve$
DECLARE prior wlt.order_payment_allocations%ROWTYPE;
BEGIN
    IF current_database()<>'bthwani_wlt_dev' OR current_user<>'bthwani_wlt_owner'
        OR current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE='42501';
    END IF;
    IF p_checkout IS NULL OR p_checkout !~ '^[A-Za-z0-9._-]{8,128}$'
       OR wlt.valid_actor_id(p_actor) IS NOT TRUE
       OR p_store IS NULL OR p_store !~ '^[a-z0-9-]{1,64}$'
       OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$'
       OR p_method IS NULL OR p_method NOT IN ('COD','WALLET','MIXED')
       OR p_total IS NULL OR p_total<=0 OR p_wallet IS NULL OR p_wallet<0 OR p_wallet>p_total
       OR (p_method='COD' AND p_wallet<>0) OR (p_method='WALLET' AND p_wallet<>p_total)
       OR (p_method='MIXED' AND (p_wallet<=0 OR p_wallet>=p_total)) THEN
        RAISE EXCEPTION 'invalid payment allocation' USING ERRCODE='23514';
    END IF;
    PERFORM wlt.lock_wallet_rights(p_actor);
    SELECT * INTO prior FROM wlt.order_payment_allocations WHERE checkout_id=p_checkout;
    IF FOUND THEN
        IF ROW(prior.actor_id,prior.store_id,prior.quote_digest,prior.method,prior.total_yer,prior.wallet_yer)
           IS DISTINCT FROM ROW(p_actor,p_store,p_digest,p_method,p_total,p_wallet) THEN
            RAISE EXCEPTION 'checkout payload conflict' USING ERRCODE='23505';
        END IF;
        IF EXISTS(SELECT 1 FROM wlt.order_payment_releases WHERE checkout_id=p_checkout) THEN RETURN 'RELEASED'; END IF;
        RETURN 'REPLAYED';
    END IF;
    IF p_wallet>0 AND wlt.available_order_wallet_yer(p_actor)<p_wallet THEN
        RAISE EXCEPTION 'insufficient available wallet funding' USING ERRCODE='23514';
    END IF;
    INSERT INTO wlt.order_payment_allocations(checkout_id,actor_id,store_id,quote_digest,method,total_yer,wallet_yer)
        VALUES(p_checkout,p_actor,p_store,p_digest,p_method,p_total,p_wallet);
    RETURN 'ALLOCATED';
END;
$reserve$;

CREATE FUNCTION wlt.release_order_payment(p_checkout text,p_actor text,p_operation text,p_reason text)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog AS $release$
DECLARE prior wlt.order_payment_releases%ROWTYPE;
BEGIN
    IF current_database()<>'bthwani_wlt_dev' OR current_user<>'bthwani_wlt_owner'
        OR current_setting('transaction_isolation')<>'read committed' THEN
        RAISE EXCEPTION 'isolated owner/read committed required' USING ERRCODE='42501';
    END IF;
    IF p_checkout IS NULL OR wlt.valid_actor_id(p_actor) IS NOT TRUE OR p_operation IS NULL OR p_operation !~ '^[A-Za-z0-9._-]{8,128}$'
        OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 300 OR p_reason<>btrim(p_reason) OR p_reason ~ '[[:cntrl:]]' THEN
        RAISE EXCEPTION 'invalid release' USING ERRCODE='23514';
    END IF;
    PERFORM wlt.lock_wallet_rights(p_actor);
    IF NOT EXISTS(SELECT 1 FROM wlt.order_payment_allocations WHERE checkout_id=p_checkout AND actor_id=p_actor) THEN
        RAISE EXCEPTION 'allocation unavailable' USING ERRCODE='23514';
    END IF;
    SELECT * INTO prior FROM wlt.order_payment_releases WHERE checkout_id=p_checkout;
    IF FOUND THEN
        IF prior.operation_id<>p_operation OR prior.reason<>p_reason THEN
            RAISE EXCEPTION 'release payload conflict' USING ERRCODE='23505';
        END IF;
        RETURN 'REPLAYED';
    END IF;
    INSERT INTO wlt.order_payment_releases(checkout_id,operation_id,reason) VALUES(p_checkout,p_operation,p_reason);
    RETURN 'RELEASED';
END;
$release$;

REVOKE ALL ON wlt.order_payment_allocations,wlt.order_payment_releases FROM PUBLIC;
REVOKE ALL ON FUNCTION wlt.allocate_order_payment(text,text,text,text,text,bigint,bigint),
    wlt.release_order_payment(text,text,text,text) FROM PUBLIC;

-- Customer-scoped recovery projection. The transport binds both predicates to
-- the authenticated actor and checkout identity; no quote digest, decision
-- reason, release operation, payment authorization or posted charge is exposed.
CREATE VIEW wlt.customer_order_payment_readback WITH (security_barrier=true) AS
SELECT a.actor_id,a.checkout_id,a.store_id,a.method,a.total_yer,a.wallet_yer,a.cash_yer,a.currency,
       CASE WHEN r.checkout_id IS NULL THEN 'ALLOCATED' ELSE 'RELEASED' END AS state
FROM wlt.order_payment_allocations a
LEFT JOIN wlt.order_payment_releases r USING(checkout_id);
REVOKE ALL ON wlt.customer_order_payment_readback FROM PUBLIC;
GRANT SELECT ON wlt.customer_order_payment_readback TO bthwani_wlt_runtime;
