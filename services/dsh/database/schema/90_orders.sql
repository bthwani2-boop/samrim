-- Fresh DSH Order persistence. Only a future admitted confirmation command
-- may insert the original, verified commercial evidence. The serving role
-- has no write grant until quote, inventory and WLT admission are proven.
CREATE TABLE __SCHEMA__.orders (
    checkout_id text PRIMARY KEY REFERENCES __SCHEMA__.checkout_intents(checkout_id),
    order_id text GENERATED ALWAYS AS ('order-' || substring(checkout_id FROM 10)) STORED UNIQUE,
    quote_version bigint NOT NULL CHECK (quote_version BETWEEN 1 AND 9007199254740991),
    quote_expires_at timestamptz NOT NULL,
    agreement_version bigint NOT NULL CHECK (agreement_version BETWEEN 1 AND 9007199254740991),
    cancellation_policy text NOT NULL CHECK (cancellation_policy IN ('OPERATIONS_ONLY','CLIENT_BEFORE_ACCEPTANCE')),
    quote_payload bytea NOT NULL CHECK (octet_length(quote_payload) BETWEEN 2 AND 262144),
    quote_digest text NOT NULL CHECK (quote_digest = encode(sha256(quote_payload),'hex')),
    confirmed_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    CHECK (isfinite(confirmed_at) AND isfinite(quote_expires_at) AND confirmed_at < quote_expires_at)
);

CREATE TRIGGER order_confirmation_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.orders
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER order_confirmation_no_truncate BEFORE TRUNCATE ON __SCHEMA__.orders
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- The current operational stage is the latest committed transition, or
-- CREATED at version one. No mutable duplicate stage or second order writer.
CREATE TABLE __SCHEMA__.order_transitions (
    order_id text NOT NULL REFERENCES __SCHEMA__.orders(order_id),
    version bigint NOT NULL CHECK (version BETWEEN 2 AND 9007199254740991),
    previous_version bigint GENERATED ALWAYS AS (CASE WHEN version > 2 THEN version-1 END) STORED,
    acting_actor_id text NOT NULL CHECK (__SCHEMA__.valid_actor_id(acting_actor_id)),
    operation_id text NOT NULL CHECK (operation_id ~ '^[A-Za-z0-9._-]{8,128}$'),
    action text NOT NULL CHECK (action IN ('ACCEPT','START_PREPARATION','MARK_READY')),
    stage text NOT NULL CHECK (stage IN ('MERCHANT_ACCEPTED','PREPARING','READY_FOR_DISPATCH','READY_FOR_STORE_CAPTAIN','READY_FOR_PICKUP')),
    occurred_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (order_id,version),
    UNIQUE (order_id,operation_id),
    FOREIGN KEY (order_id,previous_version) REFERENCES __SCHEMA__.order_transitions(order_id,version)
);
CREATE TRIGGER order_transition_immutable BEFORE UPDATE OR DELETE ON __SCHEMA__.order_transitions
FOR EACH ROW EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();
CREATE TRIGGER order_transition_no_truncate BEFORE TRUNCATE ON __SCHEMA__.order_transitions
FOR EACH STATEMENT EXECUTE FUNCTION __SCHEMA__.reject_operational_audit_rewrite();

-- A ready transition is terminal in the preparation chain. Its single inbox
-- intent belongs to the purchaser frozen by checkout, including OTHER orders.
CREATE FUNCTION __SCHEMA__.project_order_ready_notification() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $intent$
BEGIN
    INSERT INTO __SCHEMA__.actor_notifications(recipient_actor_id,event_id,kind,occurred_at)
        SELECT i.actor_id,'order-ready-'||substring(NEW.order_id FROM 7),'ORDER_READY',NEW.occurred_at
        FROM __SCHEMA__.orders AS o JOIN __SCHEMA__.checkout_intents AS i USING (checkout_id)
        WHERE o.order_id=NEW.order_id;
    RETURN NEW;
END;
$intent$;
REVOKE ALL ON FUNCTION __SCHEMA__.project_order_ready_notification() FROM PUBLIC;
CREATE TRIGGER project_order_ready_notification AFTER INSERT ON __SCHEMA__.order_transitions
FOR EACH ROW WHEN (NEW.action='MARK_READY' AND NEW.stage IN ('READY_FOR_DISPATCH','READY_FOR_STORE_CAPTAIN','READY_FOR_PICKUP'))
EXECUTE FUNCTION __SCHEMA__.project_order_ready_notification();
